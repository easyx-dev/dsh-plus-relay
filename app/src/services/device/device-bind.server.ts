/**
 * 设备绑定服务：把目标机上的插件与 relay 上的管理端账号连起来。
 *
 * 完整流程见 `#/db/schema/tunnel-bind-code` 的表注释；本模块实现它的四步：
 * `startBind`（插件申请码）→ 用户在 relay 网页批准（`approveBind`）→
 * 插件轮询（`pollBind`）领取设备密钥 → 建出归属该用户的 `tunnel_device`。
 *
 * ## 安全性质
 *
 * - 设备码**只存哈希**，明文仅返回给发起方一次；泄漏数据库也拿不到可用码。
 * - 设备码**一次性**：领取即 `claimed_at`，此后任何重放都失败。
 * - 设备码**短时**：默认 10 分钟过期，避免长期挂着的待批准请求被撞上。
 * - 批准需要**已登录的管理员**，因此设备最终必然归属某个真实账号。
 * - 轮询用**设备码明文**作为凭据：只有拿到明文的插件能领取密钥。
 *
 * 这是设备接入的**唯一**通道：没有「管理员签发注册码」这条旁路，
 * 因此每台设备都必然有一个确定的归属账号。
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, isNull, lt } from "drizzle-orm";
import { db } from "#/db/index";
import {
	type NewTunnelDevice,
	tunnelBindCode,
	tunnelDevice,
} from "#/db/schema";
import { logger } from "#/shared-services/logger";

/** 设备密钥字节数（32 字节随机值，高熵，不存在字典攻击面）。 */
const DEVICE_KEY_BYTES = 32;

/** 设备码字节数：编码后可读且熵足够抵抗在线枚举。 */
const BIND_CODE_BYTES = 16;

/** 设备码默认有效期（分钟）。 */
export const DEFAULT_BIND_TTL_MINUTES = 10;

/** 哈希一个设备码或密钥。 */
function hashSecret(secret: string): string {
	return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** 取指纹：明文前 16 字符，仅用于日志中辨识而不泄露密钥。 */
function fingerprint(secret: string): string {
	return secret.slice(0, 16);
}

/** 恒定时间比较两个十六进制摘要。 */
function hashEquals(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** 生成一个 URL 安全的随机串。 */
function randomToken(bytes: number): string {
	return randomBytes(bytes)
		.toString("base64")
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/u, "");
}

/**
 * 生成设备码。
 *
 * 用**大写字母与数字**而非 base64：设备码要人工核对（授权页上显示前 4 位），
 * 排除易混字符 `0/O`、`1/I/L` 可减少误读。
 */
function generateBindCode(): string {
	const alphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
	const bytes = randomBytes(BIND_CODE_BYTES);
	let out = "";
	for (const byte of bytes) out += alphabet[byte % alphabet.length];
	// 按 4 位分组，便于人工抄写与朗读。
	return (out.match(/.{1,4}/gu) ?? []).slice(0, 4).join("-");
}

/** `startBind` 的结果。 */
export interface StartedBind {
	/** 明文设备码：仅此一次返回给发起方。 */
	readonly code: string;
	/** 供用户打开授权页的相对路径（含设备码）。 */
	readonly verifyPath: string;
	/** 过期时刻。 */
	readonly expiresAt: Date;
}

/**
 * 第 ① 步：插件申请一个设备码。
 *
 * @param input - 插件上报的设备名与可选平台信息，以及可选的 TTL。
 * @returns 明文设备码、授权页路径与过期时间。
 */
export async function startBind(input: {
	readonly deviceName: string;
	readonly platform?: string;
	readonly dshVersion?: string;
	/** 插件上报的安装标识；重绑时据此复用原设备，保持 /d/<id>/ 地址稳定。 */
	readonly installationId?: string;
	readonly ttlMinutes?: number;
}): Promise<StartedBind> {
	const name =
		input.deviceName.trim() === "" ? "未命名设备" : input.deviceName.trim();
	const code = generateBindCode();
	const ttl = input.ttlMinutes ?? DEFAULT_BIND_TTL_MINUTES;
	const expiresAt = new Date(Date.now() + ttl * 60_000);

	await db.insert(tunnelBindCode).values({
		codeHash: hashSecret(code),
		codePrefix: code.slice(0, 4),
		requestedName: name.slice(0, 100),
		platform: input.platform?.slice(0, 50) ?? null,
		dshVersion: input.dshVersion?.slice(0, 50) ?? null,
		installationId: input.installationId?.slice(0, 100) ?? null,
		expiresAt,
	});

	// 顺手回收过期行：设备码只活 10 分钟，不清就会无限累积（每次点「登录」都有一行）。
	sweepExpired();

	logger.info(
		{ codePrefix: code.slice(0, 4), deviceName: name, expiresAt },
		"生成设备绑定码",
	);

	return {
		code,
		// 授权页是 relay 前台页面，直接挂在根路径；隧道分支只认 /d/<id>，无需前缀。
		verifyPath: `/bind?code=${encodeURIComponent(code)}`,
		expiresAt,
	};
}

/**
 * 删除已过期的设备码。
 *
 * 设备码是一次性短时凭据，过期后既不能批准也不能领取，留着只是噪音
 * （表里会长出大量永远 pending 的行）。清理放在 `startBind` 里做：
 * 那是唯一会增长该表的入口，因此不需要额外的定时任务。
 */
function sweepExpired(): void {
	const cutoff = new Date();
	// 已领取的行在 `claimedAt` 非空时同样可以回收——它们已经兑现成设备了。
	void db
		.delete(tunnelBindCode)
		.where(lt(tunnelBindCode.expiresAt, cutoff))
		.catch((error: unknown) => {
			logger.warn({ err: error }, "回收过期设备码失败（不影响本次绑定）");
		});
}

/** 设备码当前状态，供授权页展示。 */
export interface BindCodeStatus {
	/** 该码是否可用（存在、未过期、未领取）。 */
	readonly valid: boolean;
	/** 是否已被批准。 */
	readonly approved: boolean;
	/** 发起方上报的设备名。 */
	readonly requestedName: string;
	/** 平台与 DSH 版本，仅用于展示。 */
	readonly platform: string | null;
	readonly dshVersion: string | null;
	/** 过期时刻。 */
	readonly expiresAt: Date;
}

/**
 * 查设备码状态，供授权页在用户确认前展示「是哪台机器」。
 *
 * @param code - 设备码明文。
 * @returns 状态；不存在时为 undefined。
 */
export async function inspectBind(
	code: string,
): Promise<BindCodeStatus | undefined> {
	const record = await findFreshBind(code);
	if (record === undefined) return undefined;
	return {
		valid: true,
		approved: record.approvedByUserId !== null,
		requestedName: record.requestedName,
		platform: record.platform,
		dshVersion: record.dshVersion,
		expiresAt: record.expiresAt,
	};
}

/**
 * 第 ③ 步：管理员在网页上批准该设备码。
 *
 * 批准即把设备码与用户绑定；此时**还不签发密钥**——密钥要等插件来轮询领取，
 * 这样「批准」与「领取」的时序可以由插件侧决定，用户无需等待。
 *
 * @param code - 设备码明文。
 * @param userId - 批准者（已登录的管理员 id）。
 * @returns 是否批准成功；码无效、过期、已领取或已被他人批准时 false。
 */
export async function approveBind(
	code: string,
	userId: string,
): Promise<boolean> {
	const record = await findFreshBind(code);
	if (record === undefined) return false;

	// 已批准过：幂等允许同一用户重复提交（用户可能刷新了页面）。
	if (record.approvedByUserId !== null)
		return record.approvedByUserId === userId;

	await db
		.update(tunnelBindCode)
		.set({ approvedByUserId: userId, approvedAt: new Date() })
		.where(eq(tunnelBindCode.id, record.id));

	logger.info(
		{ codePrefix: record.codePrefix, userId, deviceName: record.requestedName },
		"管理员批准设备绑定",
	);
	return true;
}

/** `pollBind` 的结果。 */
export type PollBindResult =
	| { readonly state: "pending" }
	| { readonly state: "gone" }
	| {
			readonly state: "approved";
			readonly deviceId: string;
			readonly deviceKey: string;
			readonly name: string;
	  };

/**
 * 第 ④ 步：插件轮询领取设备密钥。
 *
 * 已批准则**原子地**消费该设备码并建出设备：用「条件更新 + 检查影响行数」
 * 保证并发轮询时只有一个请求能领取成功（否则同一个码会建出多台设备）。
 *
 * @param code - 设备码明文。
 * @returns 待批准 / 已失效 / 已批准并附密钥。
 */
export async function pollBind(code: string): Promise<PollBindResult> {
	const record = await findFreshBind(code);
	if (record === undefined) return { state: "gone" };
	if (record.approvedByUserId === null) return { state: "pending" };

	// 先原子占位：只有把 claimed_at 从 null 改成非 null 的那个请求算领取成功。
	const claimed = await db
		.update(tunnelBindCode)
		.set({ claimedAt: new Date() })
		.where(
			and(eq(tunnelBindCode.id, record.id), isNull(tunnelBindCode.claimedAt)),
		)
		.returning({ id: tunnelBindCode.id });

	if (claimed.length === 0) {
		// 已被并发请求领走：对这台插件而言等同于码已失效，
		// 它会重新申请一个新码（见插件侧重试逻辑）。
		return { state: "gone" };
	}

	const deviceKey = randomToken(DEVICE_KEY_BYTES);
	const keyHash = hashSecret(deviceKey);
	const keyFingerprint = fingerprint(deviceKey);

	// 复用已有设备：同一份 DSH 安装（installationId 相同）重绑时，
	// **保留原设备行与主键**，只轮换密钥。这样 `/d/<id>/` 地址在重绑后
	// 依然可用，也不会在管理端堆出一串同名的幽灵设备。
	//
	// installationId 为空（旧版插件）时退回「每次都新建」的历史行为。
	const existing =
		record.installationId === null
			? undefined
			: await findReusableDevice(record.installationId);

	let deviceId: string;
	if (existing === undefined) {
		const values: NewTunnelDevice = {
			name: record.requestedName,
			keyHash,
			keyFingerprint,
			platform: record.platform,
			dshVersion: record.dshVersion,
			installationId: record.installationId,
			status: "active",
		};
		const [created] = await db
			.insert(tunnelDevice)
			.values(values)
			.returning({ id: tunnelDevice.id });
		if (created === undefined) throw new Error("设备创建失败");
		deviceId = created.id;
	} else {
		// 轮换密钥并刷新展示信息；主键与创建时间保持不变。
		await db
			.update(tunnelDevice)
			.set({
				name: record.requestedName,
				keyHash,
				keyFingerprint,
				platform: record.platform,
				dshVersion: record.dshVersion,
				status: "active",
				// 重绑等于更换密钥：清掉旧的在线痕迹，避免沿用上一轮的判定。
				lastSeenAt: null,
				lastSeenIp: null,
				updatedAt: new Date(),
			})
			.where(eq(tunnelDevice.id, existing.id));
		deviceId = existing.id;
		logger.info(
			{ deviceId, installationId: record.installationId },
			"复用既有设备（同一安装标识重绑），已轮换密钥",
		);
	}

	await db
		.update(tunnelBindCode)
		.set({ deviceId })
		.where(eq(tunnelBindCode.id, record.id));

	logger.info(
		{
			deviceId,
			userId: record.approvedByUserId,
			name: record.requestedName,
		},
		"设备绑定完成",
	);

	return {
		state: "approved",
		deviceId,
		deviceKey,
		name: record.requestedName,
	};
}

/**
 * 找出同一份安装对应的、可被复用的设备行。
 *
 * 复用条件：
 * - `installation_id` 相同；
 * - 未被软删除；
 * - 状态是 `active` 或 `disabled`——**不复活 `revoked`**。
 *
 * 最后一条是刻意保留的安全边界：吊销是管理员明确的「这台机器不许再接入」，
 * 重绑不应该把它悄悄变回可用。要恢复必须由管理员显式启用。
 *
 * @param installationId - 插件上报的安装标识。
 * @returns 设备行（仅 id/status），或 undefined。
 */
async function findReusableDevice(
	installationId: string,
): Promise<{ readonly id: string } | undefined> {
	const [row] = await db
		.select({ id: tunnelDevice.id })
		.from(tunnelDevice)
		.where(
			and(
				eq(tunnelDevice.installationId, installationId),
				isNull(tunnelDevice.deletedAt),
				inArray(tunnelDevice.status, ["active", "disabled"]),
			),
		)
		.limit(1);
	return row;
}
/**
 * 取一个仍然可用的设备码记录。
 *
 * 「可用」= 未过期 且 未被领取。已批准但未领取的码仍可用（那是正常的中间态）。
 *
 * @param code - 设备码明文。
 * @returns 记录，或 undefined。
 */
async function findFreshBind(code: string) {
	const trimmed = code.trim().toUpperCase().replaceAll(/\s/gu, "");
	if (trimmed === "") return undefined;

	const [record] = await db
		.select()
		.from(tunnelBindCode)
		.where(eq(tunnelBindCode.codeHash, hashSecret(trimmed)))
		.limit(1);

	if (record === undefined) return undefined;
	// 双重校验：查询按哈希命中，但用恒定时间比较防止以时序区分「哈希存在与否」。
	if (!hashEquals(record.codeHash, hashSecret(trimmed))) return undefined;
	if (record.claimedAt !== null) return undefined;
	if (record.expiresAt.getTime() <= Date.now()) return undefined;
	return record;
}
