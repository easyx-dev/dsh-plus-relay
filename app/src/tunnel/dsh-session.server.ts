/**
 * relay 持有的 DSH 会话：用 launch token 换取 `dsh-auth-*` cookie 并缓存。
 *
 * ## 为什么 cookie 不下发给浏览器
 *
 * 浏览器只与 relay 认证（relay 自己的 `admin_token`）。DSH 的 cookie 属于
 * **relay 与目标机之间**的第二条会话，由 relay 注入、并在响应里剥除，浏览器
 * 从头到尾看不到任何 DSH 凭据。
 *
 * 这比「把 DSH cookie 下发到浏览器再用路径前缀隔离」简单得多：DSH 的 cookie 名
 * 只哈希 authority（`dsh-auth-<sha256(authority)>`，见 DSH `browser-auth.ts`
 * 的 `cookieName()`），同一域名下所有设备同名，下发必然互相覆盖。
 *
 * ## 换取方式
 *
 * DSH 的首访模型是 `GET /?token=<launch token>` → `303` + `Set-Cookie`。
 * 插件在 `hello` 帧里上报 token；relay **经隧道**发这次首访（relay 无法直连
 * 目标机 loopback），取出 `Set-Cookie` 后缓存。
 *
 * 换来的 cookie 绑定的是 **relay 自己的 authority**（DSH 用 `Host` 计算），
 * 与「`Host` 原样透传」天然配套。
 *
 * ## 并发去重
 *
 * 同一设备的多个请求可能同时发现「没有 cookie」而并发触发换取。这里按
 * deviceId 缓存 in-flight Promise，保证任一时刻只有一次换取在飞。
 *
 * ## 不做持久化
 *
 * token 与 cookie 都等价于目标机控制权：只存内存、不落库、不写日志。
 */

import type { TunnelSession } from "./session.js";

/** 一台设备已换取的 DSH 会话。 */
interface DeviceSession {
	/** 换取时使用的 token（用于识别 token 是否已变）。 */
	readonly forToken: string;
	/** `Cookie` 头的值，形如 `dsh-auth-xxx=...`。 */
	readonly cookie: string;
}

/** 进程级状态（Nitro dev 会重载模块，故挂 globalThis 而非模块变量）。 */
interface SessionState {
	/** deviceId → 已换取的会话。 */
	readonly sessions: Map<string, DeviceSession>;
	/** deviceId → 正在进行的换取（并发去重）。 */
	readonly pending: Map<string, Promise<DeviceSession | undefined>>;
	/** deviceId → 插件上报的 launch token。 */
	readonly tokens: Map<string, string>;
	/** deviceId → 上一次强制重换的时刻（毫秒），用于 401 风暴冷却。 */
	readonly lastRenewAt: Map<string, number>;
}

const STATE_KEY = Symbol.for("dsh-plus-relay.dshSessions");

/** 取进程级状态。 */
function state(): SessionState {
	const holder = globalThis as unknown as Record<
		symbol,
		SessionState | undefined
	>;
	holder[STATE_KEY] ??= {
		sessions: new Map(),
		pending: new Map(),
		tokens: new Map(),
		lastRenewAt: new Map(),
	};
	return holder[STATE_KEY];
}

/**
 * 记录插件上报的 launch token。
 *
 * token 变更意味着目标机重启过（launch token 是进程级），此时旧 cookie 作废。
 *
 * @param deviceId - 设备主键。
 * @param token - 插件上报的 launch token；空串表示「本机读不到」。
 */
export function rememberToken(deviceId: string, token: string): void {
	const { tokens, sessions } = state();
	if (token === "") {
		tokens.delete(deviceId);
		sessions.delete(deviceId);
		return;
	}
	const previous = tokens.get(deviceId);
	if (previous !== undefined && previous !== token) {
		sessions.delete(deviceId);
		// 新 token 到了：冷却作废，允许立刻换一份新的。
		state().lastRenewAt.delete(deviceId);
	}
	tokens.set(deviceId, token);
}

/**
 * 取该设备可用于转发的 `Cookie` 头值。
 *
 * 没有可用会话时经隧道换取一次。换取失败返回 undefined，调用方应**继续转发**
 * （让 DSH 自己回答 401），而不是直接报错——这样失败原因来自上游而非 relay 猜测。
 *
 * @param session - 该设备的隧道会话（换取必须经它发起）。
 * @param deviceId - 设备主键。
 * @param host - 浏览器使用的 authority（原样透传给 DSH）。
 * @returns `Cookie` 头的值，或 undefined。
 */
export async function dshCookieFor(
	session: TunnelSession,
	deviceId: string,
	host: string,
): Promise<string | undefined> {
	const { sessions, pending, tokens } = state();

	const existing = sessions.get(deviceId);
	const token = tokens.get(deviceId);
	// token 未上报（或读取不到）时无从换取，交给调用方走首访兜底。
	if (token === undefined || token === "") return undefined;
	if (existing !== undefined && existing.forToken === token)
		return existing.cookie;

	const inFlight = pending.get(deviceId);
	if (inFlight !== undefined) return (await inFlight)?.cookie;

	const attempt = exchange(session, token, host)
		.then((cookie) => {
			if (cookie === undefined) return undefined;
			const created: DeviceSession = { forToken: token, cookie };
			sessions.set(deviceId, created);
			return created;
		})
		.finally(() => {
			pending.delete(deviceId);
		});
	pending.set(deviceId, attempt);
	return (await attempt)?.cookie;
}

/**
 * 丢弃一台设备的会话，使下一次请求重新换取。
 *
 * 上游返回 401 时调用：cookie 可能已过期或被吊销。
 *
 * @param deviceId - 设备主键。
 */
export function invalidateDshSession(deviceId: string): void {
	state().sessions.delete(deviceId);
}

/**
 * 强制重新换取一份 DSH cookie，供 401 后重试使用。
 *
 * ## 为什么需要冷却
 *
 * 若 token 本身也已失效（目标机刚重启、插件还没重连上报新 token），
 * 每个请求都会 401 → 每次都去换 → 每次都失败，形成风暴。这里记录「上一次强换
 * 的时刻」，冷却窗口内的重复请求直接返回 undefined，让调用方把 401 如实回给
 * 浏览器，而不是无限重试。
 *
 * 冷却不阻止**首次**换取：正常过期（cookie 30 天）时第一次 401 会正常重换。
 *
 * @param session - 隧道会话。
 * @param deviceId - 设备主键。
 * @param host - 原样透传的 authority。
 * @returns 新的 cookie；冷却中或换取失败时 undefined。
 */
export async function renewDshCookie(
	session: TunnelSession,
	deviceId: string,
	host: string,
): Promise<string | undefined> {
	const { sessions, tokens, lastRenewAt } = state();
	const token = tokens.get(deviceId);
	if (token === undefined || token === "") return undefined;

	const now = Date.now();
	const previous = lastRenewAt.get(deviceId);
	if (previous !== undefined && now - previous < RENEW_COOLDOWN_MS) {
		// 冷却中：不再打扰上游，把 401 交给浏览器。
		return undefined;
	}
	lastRenewAt.set(deviceId, now);
	// 先丢弃旧记录，避免 exchange 失败时留下「看似有效」的陈旧 cookie。
	sessions.delete(deviceId);

	const cookie = await exchange(session, token, host);
	if (cookie === undefined) return undefined;
	sessions.set(deviceId, { forToken: token, cookie });
	return cookie;
}

/**
 * 设备断开/移除时清理其状态。
 *
 * token 仍保留：目标机重连时若进程未重启，token 不变，可继续复用。
 * token 是否失效由上游 401 判定。
 *
 * @param deviceId - 设备主键。
 */
export function forgetDevice(deviceId: string): void {
	const { pending, lastRenewAt } = state();
	pending.delete(deviceId);
	// 冷却也一并清掉：设备重连后应能立即重换，而不是等冷却结束。
	lastRenewAt.delete(deviceId);
}

/** 诊断：当前已换取会话的设备数。 */
export function dshSessionCount(): number {
	return state().sessions.size;
}

// ---------------------------------------------------------------------------
// 内部
// ---------------------------------------------------------------------------

/** 换取超时（毫秒）。换取只是一次本机 303，正常远快于此。 */
const EXCHANGE_TIMEOUT_MS = 15_000;

/**
 * 401 后强制重换的冷却窗口（毫秒）。
 *
 * 防止「token 也失效」时每个请求都去换一次，形成重试风暴。
 * 取值参考：目标机重启后插件会在 1s–30s 内重连并上报新 token，
 * 因此这个窗口只需覆盖「重连前的空档」，不需要很长。
 */
const RENEW_COOLDOWN_MS = 5_000;

/**
 * 经隧道向 DSH 发起首访，取出会话 cookie。
 *
 * @param session - 隧道会话。
 * @param token - launch token。
 * @param host - 原样透传的 authority。
 * @returns `Cookie` 头的值（`name=value`），失败时 undefined。
 */
async function exchange(
	session: TunnelSession,
	token: string,
	host: string,
): Promise<string | undefined> {
	const query = new URLSearchParams({ token }).toString();
	try {
		const response = await session.request({
			method: "GET",
			path: `/?${query}`,
			headers: { host },
		});
		return cookieFrom(response.headers, response.status);
	} catch {
		// 换取失败不抛出：调用方继续转发，由 DSH 给出真实响应。
		return undefined;
	}
}

/**
 * 从响应头里取出 DSH 会话 cookie。
 *
 * DSH 首访成功是 `303` + `Set-Cookie`。这里只取 `dsh-auth-` 开头的 cookie，
 * 并只保留 `name=value`（属性由 relay 自己决定，不再回传给浏览器）。
 *
 * @param headers - 隧道回传的头表。
 * @param status - 上游状态码（仅用于日志语义）。
 * @returns `name=value`，或 undefined。
 */
export function cookieFrom(
	headers: Record<string, string>,
	status: number,
): string | undefined {
	void status;
	const raw = headers["set-cookie"];
	if (raw === undefined) return undefined;
	// 插件把多条 cookie 用 \n 连接；取第一条 dsh-auth-*。
	for (const one of raw.split("\n")) {
		const pair = one.split(";", 1)[0]?.trim() ?? "";
		if (pair.startsWith("dsh-auth-")) return pair;
	}
	return undefined;
}

/** 换取超时常量对外暴露，供探针断言。 */
export { EXCHANGE_TIMEOUT_MS };
