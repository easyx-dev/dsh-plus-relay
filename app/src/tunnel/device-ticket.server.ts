/**
 * 隧道访问票据：让浏览器能加载 `/d/<id>/` 下的 DSH 页面。
 *
 * ## 为什么需要它
 *
 * 本项目**不用 cookie 承载登录态**：登录走 `Authorization: Bearer <jwt>`，
 * JWT 存在客户端本地，业务接口每次请求带上。
 *
 * 但 `/d/<id>/` 那一跳要加载的是 DSH **自己的页面**，浏览器会发起三类请求：
 *
 *   1. 文档与静态资源（`<script src>` / `<link href>`）
 *   2. 页内 `fetch`（DSH 的 `/api/*`）
 *   3. `new WebSocket(url)`（`/api/remote.mux`）
 *
 * 其中 **1 和 3 在浏览器里无法携带自定义 header** ——
 * `<script>` 没有 headers 概念，`WebSocket` 构造函数也没有该参数。
 * 所以「每次请求带 Bearer」在这条路径上物理不可行。
 *
 * ## 做法
 *
 * 门户页用 header（已登录）调 `issueDeviceTicketSFn` 换一张**一次性票据**，
 * 然后 `location.assign('/d/<id>/?t=<票据>')`。中间件校验票据后：
 *
 *   - 把它换成一份**绑定到该设备**的传输凭据（cookie），供 1/2/3 复用；
 *   - 票据本身随即作废（一次性），所以它出现在 URL 里（历史/日志）也不可重放。
 *
 * 传输凭据只对**这一台设备**有效（见 {@link readDevicePass}），
 * 且有效期很短——它不是登录态，泄漏面被压到最小。
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { logger } from "#/shared-services/logger";

/** 票据字节数。 */
const TICKET_BYTES = 32;

/** 票据有效期（毫秒）：只够一次页面加载，浏览器随即用 cookie 继续。 */
const TICKET_TTL_MS = 2 * 60_000;

/** 传输凭据（cookie）有效期：一次会话够用，过期后重新换票。 */
export const DEVICE_PASS_TTL_MS = 30 * 60_000;

/** 传输凭据的 cookie 名。 */
export const DEVICE_PASS_COOKIE = "dsh_device_pass";

/** 一张待兑换的票据。 */
interface Ticket {
	readonly deviceId: string;
	readonly userId: string;
	readonly expiresAt: number;
}

/** 进程级票据表（Nitro dev 会重载模块，故挂 globalThis）。 */
interface TicketState {
	/** ticket → 待兑换记录。 */
	readonly tickets: Map<string, Ticket>;
}

const STATE_KEY = Symbol.for("dsh-plus-relay.deviceTickets");

/** 取进程级状态。 */
function state(): TicketState {
	const holder = globalThis as unknown as Record<
		symbol,
		TicketState | undefined
	>;
	holder[STATE_KEY] ??= { tickets: new Map() };
	return holder[STATE_KEY];
}

/** 哈希票据/凭据。 */
function hashSecret(secret: string): string {
	return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** 恒定时间比较两个十六进制摘要。 */
function hashEquals(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** 生成 URL 安全的随机串。 */
function randomToken(bytes: number): string {
	return randomBytes(bytes)
		.toString("base64")
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/u, "");
}

/**
 * 签发一张通往某台设备的一次性票据。
 *
 * 调用方必须**已经确认该设备属于该用户**（见 `tunnel-client.server.ts`）：
 * 本模块只负责「票据 → 凭据」的兑换，不做归属判断，
 * 避免把授权规则复制到两处。
 *
 * @param deviceId - 设备主键。
 * @param userId - 已登录的客户端用户。
 * @returns 明文票据。
 */
export function issueDeviceTicket(deviceId: string, userId: string): string {
	const ticket = randomToken(TICKET_BYTES);
	state().tickets.set(hashSecret(ticket), {
		deviceId,
		userId,
		expiresAt: Date.now() + TICKET_TTL_MS,
	});
	// 顺手清理过期票据，避免长期运行的进程里越积越多。
	sweepExpired();
	return ticket;
}

/** 删除已过期的票据。 */
function sweepExpired(): void {
	const { tickets } = state();
	const now = Date.now();
	for (const [key, ticket] of tickets) {
		if (ticket.expiresAt <= now) tickets.delete(key);
	}
}

/**
 * 兑换票据（一次性）。
 *
 * @param ticket - 明文票据。
 * @returns 绑定信息，或 undefined（不存在／已用过／已过期）。
 */
export function redeemDeviceTicket(ticket: string): Ticket | undefined {
	const { tickets } = state();
	const key = hashSecret(ticket);
	const found = tickets.get(key);
	if (found === undefined) return undefined;
	// 一次性：无论后续校验是否通过都删掉，避免暴力重放窗口。
	tickets.delete(key);
	if (found.expiresAt <= Date.now()) {
		logger.warn({ deviceId: found.deviceId }, "隧道访问票据已过期");
		return undefined;
	}
	return found;
}

/** 一份绑定到具体设备的传输凭据。 */
interface DevicePass {
	readonly deviceId: string;
	readonly userId: string;
	readonly expiresAt: number;
}

/** 进程级传输凭据表。 */
interface PassState {
	readonly passes: Map<string, DevicePass>;
}

const PASS_STATE_KEY = Symbol.for("dsh-plus-relay.devicePasses");

/** 取凭据表。 */
function passState(): PassState {
	const holder = globalThis as unknown as Record<symbol, PassState | undefined>;
	holder[PASS_STATE_KEY] ??= { passes: new Map() };
	return holder[PASS_STATE_KEY];
}

/**
 * 为一次票据兑换签发生效的传输凭据。
 *
 * @param deviceId - 设备主键。
 * @param userId - 已登录的客户端用户。
 * @param ttlMs - 有效期，默认 {@link DEVICE_PASS_TTL_MS}。
 * @returns 明文凭据（放入 cookie）。
 */
export function issueDevicePass(
	deviceId: string,
	userId: string,
	ttlMs: number = DEVICE_PASS_TTL_MS,
): string {
	const pass = randomToken(TICKET_BYTES);
	passState().passes.set(hashSecret(pass), {
		deviceId,
		userId,
		expiresAt: Date.now() + ttlMs,
	});
	return pass;
}

/**
 * 校验传输凭据是否可用于**指定设备**。
 *
 * 关键性质：凭据与设备**绑定**。持有 A 设备的凭据不能访问 B 设备，
 * 因此即使凭据通过 URL 或日志泄漏，影响面也限于那一台设备。
 *
 * @param pass - 明文凭据。
 * @param deviceId - 本次请求要访问的设备。
 * @returns 是否放行。
 */
export function verifyDevicePass(pass: string, deviceId: string): boolean {
	const { passes } = passState();
	const found = passes.get(hashSecret(pass));
	if (found === undefined) return false;
	if (!hashEquals(found.deviceId, deviceId)) return false;
	if (found.expiresAt <= Date.now()) {
		passes.delete(hashSecret(pass));
		return false;
	}
	return true;
}

/** 从 Cookie 头里解析出传输凭据。 */
export function readDevicePass(
	cookieHeader: string | null,
): string | undefined {
	if (cookieHeader === null) return undefined;
	for (const part of cookieHeader.split(";")) {
		const eq = part.indexOf("=");
		if (eq === -1) continue;
		if (part.slice(0, eq).trim() !== DEVICE_PASS_COOKIE) continue;
		const value = part.slice(eq + 1).trim();
		return value === "" ? undefined : value;
	}
	return undefined;
}
