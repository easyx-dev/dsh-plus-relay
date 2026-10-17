/**
 * 设备与注册码的服务层。
 *
 * 认证模型（见 dsh-plus/docs/06-隧道协议.md §5）：
 *
 *   ① 管理端生成注册码（一次性、短时）
 *   ② 插件用注册码换取长期设备密钥，明文只在此时返回一次
 *   ③ 之后每次连接用设备密钥认证；relay 只比对哈希
 *
 * 密钥用 sha256 而非 bcrypt：设备密钥是 32 字节随机值（高熵），不存在
 * 字典攻击面，而隧道握手在每次连接时都要校验，需要廉价且恒定时间的比较。
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "#/db/index";
import {
	type NewTunnelDevice,
	type TunnelDevice,
	tunnelDevice,
	tunnelEnrollCode,
} from "#/db/schema";
import { logger } from "#/shared-services/logger";

/** 设备密钥字节数。 */
const DEVICE_KEY_BYTES = 32;

/** 注册码字节数（编码后更长，但熵足够）。 */
const ENROLL_CODE_BYTES = 24;

/** 注册码默认有效期（分钟）。 */
export const DEFAULT_ENROLL_TTL_MINUTES = 15;

/** 设备状态。 */
export type DeviceStatus = "active" | "disabled" | "revoked";

/** 哈希一个密钥或注册码。 */
function hashSecret(secret: string): string {
	return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** 取指纹：明文前 8 个字符，仅用于日志中辨识。 */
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

/** 校验 authority 形状：bare host[:port]，与 DSH 的 trustedHosts 要求一致。 */
export function assertBareAuthority(value: string): string {
	const trimmed = value.trim().toLowerCase();
	if (trimmed === "") throw new Error("publicHost 不能为空");
	// 用 WHATWG 解析做与 DSH 一致的规范化检查，拒绝路径、用户信息等。
	let url: URL;
	try {
		url = new URL(`http://${trimmed}`);
	} catch {
		throw new Error(
			`publicHost ${JSON.stringify(value)} 不是合法的 host[:port]`,
		);
	}
	const canonical =
		url.port === "" ? url.hostname : `${url.hostname}:${url.port}`;
	if (canonical !== trimmed) {
		throw new Error(
			`publicHost ${JSON.stringify(value)} 必须是不含路径/用户信息的裸 authority（应为 ${JSON.stringify(canonical)}）`,
		);
	}
	return canonical;
}

/** 生成注册码的结果。 */
export interface IssuedEnrollCode {
	/** 明文注册码：仅此一次返回。 */
	readonly code: string;
	/** 过期时刻。 */
	readonly expiresAt: Date;
	/** 记录主键。 */
	readonly id: string;
}

/**
 * 生成一个注册码。
 *
 * @param input - 预绑定的设备名与 authority，以及可选的 TTL 与生成者。
 * @returns 明文注册码（仅此一次可见）与过期时间。
 */
export async function issueEnrollCode(input: {
	readonly expectedName: string;
	readonly publicHost: string;
	readonly ttlMinutes?: number;
	readonly createdBy?: string;
}): Promise<IssuedEnrollCode> {
	const name = input.expectedName.trim();
	if (name === "") throw new Error("设备名不能为空");
	const publicHost = assertBareAuthority(input.publicHost);

	const code = randomToken(ENROLL_CODE_BYTES);
	const ttl = input.ttlMinutes ?? DEFAULT_ENROLL_TTL_MINUTES;
	const expiresAt = new Date(Date.now() + ttl * 60_000);

	const [row] = await db
		.insert(tunnelEnrollCode)
		.values({
			codeHash: hashSecret(code),
			expectedName: name,
			publicHost,
			expiresAt,
			createdBy: input.createdBy ?? null,
		})
		.returning({ id: tunnelEnrollCode.id });

	if (row === undefined) throw new Error("注册码创建失败");
	logger.info(
		{ expectedName: name, publicHost, expiresAt },
		"生成隧道设备注册码",
	);
	return { code, expiresAt, id: row.id };
}

/** 注册结果。 */
export interface EnrolledDevice {
	readonly deviceId: string;
	readonly deviceKey: string;
	readonly publicHost: string;
	readonly name: string;
}

/**
 * 用注册码换取设备密钥。
 *
 * 注册码一次性：成功后立刻标记已用；已用/过期/不匹配都返回 undefined，
 * 调用方统一以 401 回应，不区分原因以免暴露注册码有效性。
 *
 * @param input - 注册码与设备自报信息。
 * @returns 新设备凭据，或 undefined（注册码无效）。
 */
export async function enrollDevice(input: {
	readonly code: string;
	readonly deviceName?: string;
	readonly platform?: string;
	readonly dshVersion?: string;
}): Promise<EnrolledDevice | undefined> {
	const codeHash = hashSecret(input.code.trim());

	const [record] = await db
		.select()
		.from(tunnelEnrollCode)
		.where(eq(tunnelEnrollCode.codeHash, codeHash))
		.limit(1);

	if (record === undefined) {
		logger.warn(
			{ fingerprint: fingerprint(input.code) },
			"设备注册失败：注册码不存在",
		);
		return undefined;
	}
	if (record.usedAt !== null) {
		logger.warn({ codeId: record.id }, "设备注册失败：注册码已被使用");
		return undefined;
	}
	if (record.expiresAt.getTime() <= Date.now()) {
		logger.warn({ codeId: record.id }, "设备注册失败：注册码已过期");
		return undefined;
	}

	// 设备名以注册码预绑定的为准：注册码是操作者签发的，设备自报值不可信。
	const name = record.expectedName;
	// 同一 authority 已有设备时拒绝，保证 Host 路由的唯一性。
	const existing = await db
		.select({ id: tunnelDevice.id })
		.from(tunnelDevice)
		.where(
			and(
				eq(tunnelDevice.publicHost, record.publicHost),
				isNull(tunnelDevice.deletedAt),
			),
		)
		.limit(1);
	if (existing.length > 0) {
		logger.warn(
			{ publicHost: record.publicHost, deviceId: existing[0]?.id },
			"设备注册失败：该 authority 已被占用",
		);
		return undefined;
	}

	const deviceKey = randomToken(DEVICE_KEY_BYTES);
	const values: NewTunnelDevice = {
		name,
		keyHash: hashSecret(deviceKey),
		keyFingerprint: fingerprint(deviceKey),
		publicHost: record.publicHost,
		platform: input.platform?.slice(0, 50) ?? null,
		dshVersion: input.dshVersion?.slice(0, 50) ?? null,
		status: "active",
	};

	const [device] = await db.insert(tunnelDevice).values(values).returning({
		id: tunnelDevice.id,
	});

	if (device === undefined) throw new Error("设备创建失败");

	await db
		.update(tunnelEnrollCode)
		.set({ usedAt: new Date(), usedByDeviceId: device.id })
		.where(eq(tunnelEnrollCode.id, record.id));

	logger.info(
		{ deviceId: device.id, name, publicHost: record.publicHost },
		"隧道设备注册成功",
	);
	return {
		deviceId: device.id,
		deviceKey,
		publicHost: record.publicHost,
		name,
	};
}

/**
 * 校验设备密钥。
 *
 * @param presentedKey - 连接时出示的密钥明文。
 * @returns 匹配且状态为 active 的设备，或 undefined。
 */
export async function verifyDeviceKey(
	presentedKey: string,
): Promise<TunnelDevice | undefined> {
	if (presentedKey === "") return undefined;
	const hash = hashSecret(presentedKey);

	// 先按哈希精确匹配：设备密钥高熵，无需遍历全部设备。
	const [device] = await db
		.select()
		.from(tunnelDevice)
		.where(and(eq(tunnelDevice.keyHash, hash), isNull(tunnelDevice.deletedAt)))
		.limit(1);

	// 双保险：即使查询命中，也做一次恒定时间比较。
	if (device === undefined || !hashEquals(device.keyHash, hash))
		return undefined;
	if (device.status !== "active") {
		logger.warn(
			{ deviceId: device.id, status: device.status },
			"隧道认证被拒：设备状态非 active",
		);
		return undefined;
	}
	return device;
}

/** 列出所有设备（含状态），按创建时间倒序。 */
export async function listDevices(): Promise<TunnelDevice[]> {
	return db
		.select()
		.from(tunnelDevice)
		.where(isNull(tunnelDevice.deletedAt))
		.orderBy(desc(tunnelDevice.createdAt));
}

/** 按主键读一个设备。 */
export async function getDevice(id: string): Promise<TunnelDevice | undefined> {
	const [device] = await db
		.select()
		.from(tunnelDevice)
		.where(and(eq(tunnelDevice.id, id), isNull(tunnelDevice.deletedAt)))
		.limit(1);
	return device;
}

/** 更新设备状态。 */
export async function setDeviceStatus(
	id: string,
	status: DeviceStatus,
): Promise<TunnelDevice | undefined> {
	const [device] = await db
		.update(tunnelDevice)
		.set({ status, updatedAt: new Date() })
		.where(and(eq(tunnelDevice.id, id), isNull(tunnelDevice.deletedAt)))
		.returning();
	return device;
}

/** 软删除一个设备（吊销并移出列表）。 */
export async function deleteDevice(id: string): Promise<boolean> {
	const [device] = await db
		.update(tunnelDevice)
		.set({ deletedAt: new Date(), status: "revoked", updatedAt: new Date() })
		.where(and(eq(tunnelDevice.id, id), isNull(tunnelDevice.deletedAt)))
		.returning({ id: tunnelDevice.id });
	return device !== undefined;
}

/** 记录一次隧道建立。 */
export async function markDeviceSeen(
	id: string,
	remoteAddress: string | undefined,
): Promise<void> {
	await db
		.update(tunnelDevice)
		.set({ lastSeenAt: new Date(), lastSeenIp: remoteAddress ?? null })
		.where(eq(tunnelDevice.id, id));
}

/**
 * 判断一个 authority 是否已注册为某台设备的公开域名。
 *
 * 用于区分「已注册但当前离线」与「根本不是本 relay 的域名」：
 * 前者应返回 503（设备暂时不可达），后者应返回 404（不泄露本 relay 服务哪些域名）。
 *
 * @param publicHost - 请求的 Host（可含端口；比较时忽略端口）。
 * @returns 是否已注册。
 */
export async function isRegisteredHost(publicHost: string): Promise<boolean> {
	const bare = publicHost.trim().toLowerCase();
	const withoutPort = bare.includes(":")
		? bare.slice(0, bare.indexOf(":"))
		: bare;
	if (withoutPort === "") return false;

	const [row] = await db
		.select({ id: tunnelDevice.id })
		.from(tunnelDevice)
		.where(
			and(
				// 用 lower() 比较：Host 大小写不敏感，而库里存的是注册时的原样值。
				sql`lower(${tunnelDevice.publicHost}) in (${withoutPort}, ${bare})`,
				isNull(tunnelDevice.deletedAt),
			),
		)
		.limit(1);
	return row !== undefined;
}

/** 列出仍有效的注册码（未使用且未过期）。 */
export async function listPendingEnrollCodes(): Promise<
	Array<{
		id: string;
		expectedName: string;
		publicHost: string;
		expiresAt: Date;
	}>
> {
	const rows = await db
		.select({
			id: tunnelEnrollCode.id,
			expectedName: tunnelEnrollCode.expectedName,
			publicHost: tunnelEnrollCode.publicHost,
			expiresAt: tunnelEnrollCode.expiresAt,
			usedAt: tunnelEnrollCode.usedAt,
		})
		.from(tunnelEnrollCode)
		.orderBy(desc(tunnelEnrollCode.createdAt))
		.limit(50);
	return rows
		.filter(
			(row) => row.usedAt === null && row.expiresAt.getTime() > Date.now(),
		)
		.map(({ id, expectedName, publicHost, expiresAt }) => ({
			id,
			expectedName,
			publicHost,
			expiresAt,
		}));
}
