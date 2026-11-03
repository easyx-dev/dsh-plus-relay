/**
 * frps server plugin 钩子服务：把「谁在接入、要建什么代理」的判定留在 relay。
 *
 * ## 为什么需要它
 *
 * 隧道数据面交给 frp 后，接入认证不能一并外流：frps 的 httpPlugins 会在
 * Login / NewProxy 等操作前回调本服务，relay 据此决定放行或拒绝。这样
 * 「第②层」的判定逻辑仍然只有一处（本文件）。
 *
 * ## 安全边界
 *
 * 钩子端点必须**只**接受 frps（同容器 loopback）来源。它不是一个公开策略端点：
 * 若公网可达，任何人都能通过它探测设备是否存在、或替自己开一个代理。
 * 因此除来源校验外，还要求一个由部署注入的共享密钥头（FRP_HOOK_SECRET）。
 *
 * ## 在线状态
 *
 * frps 的 Ping 钩子默认每 10s 一台设备一次。若每次都写库，SQLite 会成为
 * 高频写点。这里先在**内存**记录心跳，由定时任务批量落库（见 flushFrpPresence），
 * 并让管理端以「最近 90s 内有心跳」为在线口径——而不是「表里有记录」。
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "#/db/index";
import { tunnelDevice } from "#/db/schema";
import { logger } from "#/shared-services/logger";

/** frps 钩子操作的种类（只声明本项目使用的四个）。 */
export type FrpHookOp = "Login" | "NewProxy" | "CloseProxy" | "Ping";

/** 钩子请求的判定结果：放行或拒绝。不可信内容一律拒绝。 */
export type FrpHookDecision =
	| { readonly kind: "allow" }
	| { readonly kind: "reject"; readonly reason: string };

/** 判定为在线的心跳新鲜度窗口（毫秒）。 */
export const PRESENCE_FRESH_MS = 90_000;

/** 虚拟域名的后缀：容器内路由键，不参与公网 DNS。 */
const INTERNAL_DOMAIN_SUFFIX = ".relay-internal";

/**
 * frp 代理名：与设备一一对应，且固定可推导。
 *
 * @param deviceId - 设备主键。
 * @returns 代理名。
 */
export function frpProxyName(deviceId: string): string {
	return "d-" + deviceId;
}

/**
 * 设备在 frp 侧的虚拟域名（仅用于 relay 到 frps 的转发路由）。
 *
 * @param deviceId - 设备主键。
 * @returns 虚拟域名。
 */
export function frpInternalDomain(deviceId: string): string {
	return deviceId + INTERNAL_DOMAIN_SUFFIX;
}

/** 一台设备的内存心跳状态。 */
interface Presence {
	/** 最近一次心跳时间戳（毫秒）。 */
	lastSeenAt: number;
	/** 最近一次来源地址。 */
	lastSeenIp: string | undefined;
	/** 已落库的时间戳，用于跳过无变化的批量写。 */
	flushedAt: number | undefined;
}

/** 进程级状态：Nitro dev 会重载模块，故挂 globalThis 而非模块变量。 */
interface FrpState {
	/** deviceId 到心跳的映射。 */
	readonly presence: Map<string, Presence>;
}

const STATE_KEY = Symbol.for("dsh-plus-relay.frpHooks");

/**
 * 取进程级状态。
 *
 * @returns 状态对象。
 */
function state(): FrpState {
	const holder = globalThis as unknown as Record<symbol, FrpState | undefined>;
	holder[STATE_KEY] ??= { presence: new Map() };
	return holder[STATE_KEY] as FrpState;
}

/**
 * 哈希一个密钥或设备码。
 *
 * @param secret - 明文。
 * @returns 十六进制摘要。
 */
function hashSecret(secret: string): string {
	return createHash("sha256").update(secret, "utf8").digest("hex");
}

/**
 * 恒定时间比较两个十六进制摘要。
 *
 * @param a - 摘要一。
 * @param b - 摘要二。
 * @returns 是否相等。
 */
function hashEquals(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}
/**
 * 校验钩子路径段里的共享密钥。
 *
 * ## 为什么密钥放在路径里
 *
 * frps 的 `httpPlugins` **不支持自定义请求头**（配置结构只有 name/addr/path/ops，
 * 实测发出的头仅 host / user-agent / content-type / x-frp-reqid），因此共享密钥只能
 * 放进 `path`；而查询串会被 frps 暴力拼接成 `/x?s=1?op=Login`，所以只能放路径段。
 *
 * 未配置 FRP_HOOK_SECRET 时**拒绝所有请求**：宁可让隧道连不上，也不让一个无法
 * 鉴权的策略端点对外可用。部署必须显式注入该变量。
 *
 * @param presented - 请求路径里的密钥段。
 * @returns 是否通过。
 */
export function verifyHookPathSecret(presented: string | undefined): boolean {
	const expected = process.env.FRP_HOOK_SECRET ?? "";
	if (expected === "" || presented === undefined || presented === "")
		return false;
	return hashEquals(hashSecret(presented), hashSecret(expected));
}

/**
 * 判断直连对端是否来自**受信来源**。
 *
 * ## 为什么不再要求「必须是 loopback」
 *
 * 原实现假定 frps 与 relay **同容器**，钩子必然来自 `127.0.0.1`。真实部署里它们是
 * **两个容器**（见 `docker-compose.yml`），frps 通过服务名回调，来源是容器网段
 * 的地址（如 `172.18.0.2`）。按 loopback 判定会让所有隧道接入失败，症状是
 * frpc 反复报 `send Login request to plugin error`——很难第一眼归因到「来源校验」。
 *
 * ## 那么安全性由什么保证
 *
 * 1. **路径密钥**（`FRP_HOOK_SECRET`）：这是真正的门。未配置时端点拒绝一切请求；
 *    配置后需完全匹配。该值只存在于 frps 配置与 relay 环境中。
 * 2. **该端点不对外暴露**：relay 的部署形态里 3000 只经反代暴露应用路径，
 *    `/api/frp/hooks/*` 不在反代放行清单内（见 docs/08 §5.3）。
 *
 * 因此这里退化为**排除明确不可信的来源**（公网来源与缺失地址），保留对
 * 私有网段与 loopback 的接受。若要进一步收紧，应改为「只接受 frps 的容器地址」，
 * 但那会把 compose 的网络细节写进应用代码，代价更大。
 *
 * @param directAddress - 直连对端地址（不取 x-forwarded-for，避免被伪造）。
 * @returns 是否可接受。
 */
export function isHookSourceAllowed(
	directAddress: string | undefined,
): boolean {
	if (directAddress === undefined) return false;
	const addr = directAddress.trim();
	if (addr === "") return false;
	// IPv4 映射的 IPv6 写法规整成 IPv4 再看网段。
	const v4 = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
	if (v4 === "::1" || v4 === "127.0.0.1" || v4.startsWith("127.")) return true;
	// 私有网段：容器网络（172.16/12、10/8、192.168/16）与 IPv6 ULA。
	if (v4.startsWith("10.")) return true;
	if (/^172\.(1[6-9]|2[0-9]|3[01])\./u.test(v4)) return true;
	if (v4.startsWith("192.168.")) return true;
	if (v4.startsWith("fc") || v4.startsWith("fd")) return true;
	return false;
}

/**
 * 处理一次 Login：校验设备身份与状态。
 *
 * @param metas - frpc 带来的 metadatas 表。
 * @param clientAddress - frpc 的来源地址（仅审计）。
 * @returns 判定结果。
 */
export async function handleLogin(
	metas: Record<string, string>,
	clientAddress: string | undefined,
): Promise<FrpHookDecision> {
	const deviceId = metas.deviceId ?? "";
	const deviceKey = metas.deviceKey ?? "";
	if (deviceId === "" || deviceKey === "")
		return { kind: "reject", reason: "missing device identity" };

	const hash = hashSecret(deviceKey);
	const [device] = await db
		.select()
		.from(tunnelDevice)
		.where(and(eq(tunnelDevice.id, deviceId), isNull(tunnelDevice.deletedAt)))
		.limit(1);

	// 双保险：查询已按主键命中，再做恒定时间比较。
	if (device === undefined || !hashEquals(device.keyHash, hash)) {
		logger.warn(
			{ deviceId, clientAddress },
			"frp 接入被拒：设备不存在或密钥不匹配",
		);
		return { kind: "reject", reason: "device credential rejected" };
	}
	if (device.status !== "active") {
		logger.warn(
			{ deviceId, status: device.status },
			"frp 接入被拒：设备状态非 active",
		);
		return { kind: "reject", reason: "device is " + device.status };
	}

	rememberPresence(deviceId, clientAddress);
	logger.info(
		{ deviceId, clientAddress, name: device.name },
		"frp 设备接入通过",
	);
	return { kind: "allow" };
}
/** NewProxy 的 content 形状（只声明本服务判定的字段）。 */
export interface NewProxyContent {
	readonly proxy_name?: unknown;
	readonly proxy_type?: unknown;
	readonly custom_domains?: unknown;
	readonly user?: { readonly metas?: Record<string, string> } | undefined;
}

/**
 * 处理一次 NewProxy：把「这台设备只许占它自己的命名空间」变成策略。
 *
 * 校验代理名、代理类型与虚拟域名三项归属。任一项不符即拒绝：frp 的通用能力
 * 不能被一台设备借走（开任意端口已由 frps 的 allowPorts = [] 另行封死）。
 *
 * @param content - NewProxy 的 content。
 * @returns 判定结果。
 */
export function handleNewProxy(content: NewProxyContent): FrpHookDecision {
	const deviceId = content.user?.metas?.deviceId ?? "";
	if (deviceId === "")
		return { kind: "reject", reason: "proxy has no device identity" };

	const proxyName =
		typeof content.proxy_name === "string" ? content.proxy_name : "";
	if (proxyName !== frpProxyName(deviceId))
		return { kind: "reject", reason: "proxy name does not match the device" };

	if (content.proxy_type !== "http")
		return { kind: "reject", reason: "only http proxies are allowed" };

	const domains = Array.isArray(content.custom_domains)
		? content.custom_domains.filter((d): d is string => typeof d === "string")
		: [];
	if (domains.length !== 1 || domains[0] !== frpInternalDomain(deviceId))
		return { kind: "reject", reason: "domain does not belong to the device" };

	logger.info({ deviceId, proxyName }, "frp 代理创建通过");
	return { kind: "allow" };
}

/**
 * 记录一次心跳（仅内存）。
 *
 * @param deviceId - 设备主键。
 * @param remoteAddress - 来源地址。
 */
export function rememberPresence(
	deviceId: string,
	remoteAddress: string | undefined,
): void {
	const existing = state().presence.get(deviceId);
	state().presence.set(deviceId, {
		lastSeenAt: Date.now(),
		lastSeenIp: remoteAddress,
		flushedAt: existing?.flushedAt,
	});
}

/**
 * 清除一台设备的内存心跳（CloseProxy 或显式断开时调用）。
 *
 * @param deviceId - 设备主键。
 */
export function forgetPresence(deviceId: string): void {
	state().presence.delete(deviceId);
}

/**
 * 该设备最近是否活着。
 *
 * 以心跳新鲜度判定而非「表里有记录」：前者能反映真实断连，后者会把僵死
 * 连接一直显示为在线。
 *
 * @param deviceId - 设备主键。
 * @returns 是否在 PRESENCE_FRESH_MS 内有过心跳。
 */
export function isDeviceFresh(deviceId: string): boolean {
	const entry = state().presence.get(deviceId);
	if (entry === undefined) return false;
	return Date.now() - entry.lastSeenAt <= PRESENCE_FRESH_MS;
}
/**
 * 把内存心跳批量落库。
 *
 * 只写有变化的条目：心跳每 10s 一次而落库每 30s 一次，每次落库都写会把
 * 「在线」变成高频写路径。
 *
 * @returns 实际写入的设备数。
 */
export async function flushFrpPresence(): Promise<number> {
	const { presence } = state();
	let written = 0;
	for (const [deviceId, entry] of presence) {
		if (entry.flushedAt !== undefined && entry.flushedAt >= entry.lastSeenAt)
			continue;
		await db
			.update(tunnelDevice)
			.set({
				lastSeenAt: new Date(entry.lastSeenAt),
				lastSeenIp: entry.lastSeenIp ?? null,
			})
			.where(eq(tunnelDevice.id, deviceId));
		entry.flushedAt = entry.lastSeenAt;
		written += 1;
	}
	return written;
}

/** 清空内存心跳（测试与进程关闭用）。 */
export function resetFrpPresence(): void {
	state().presence.clear();
}
