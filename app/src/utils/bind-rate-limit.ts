/**
 * 设备码端点的限流闸门。
 *
 * 这两个端点是**公开**的（目标机没有登录态），因此谁都能调。设备码本身高熵、
 * 一次性、只存哈希，枚举不动；真正的风险是「无限调用」——每条 `start` 都会
 * 往 `tunnel_bind_code` 插一行并触发一次过期清扫，是一次可放大的写路径。
 *
 * 两个维度同时限：
 *   - 按 IP：正常插件一次绑定只请求一两次，20 次/10 分钟足够宽松；
 *   - 进程级总闸门：`X-Forwarded-For` 由客户端提供，**可以伪造**，
 *     换 IP 就能绕过按 IP 的那一层，只有总闸门是攻击者改不了的。
 */

import { getRequestIP } from "@tanstack/react-start/server";
import { rateLimiters, retryAfterSeconds } from "#/shared-services/rate-limit";
import { apiJson } from "#/utils/api-json";

/** 端点种类，用于区分计数键。 */
export type BindEndpointKind = "start" | "poll";

/**
 * 取调用方地址。
 *
 * 与全站口径一致：信任 `x-forwarded-for` 最左值（必须部署在受信反代之后）。
 * 拿不到请求上下文时回退成固定键——此时按 IP 的那层退化为全局限流，
 * 仍然是有界的。
 *
 * @returns 地址字符串。
 */
function callerAddress(): string {
	try {
		return getRequestIP({ xForwardedFor: true }) ?? "unknown";
	} catch {
		return "unknown";
	}
}

/**
 * 记一次调用并判定是否放行。
 *
 * @param kind - 端点种类。
 * @returns 放行时 undefined；被拒时给出需要等待的毫秒数。
 */
export function consumeBindRateLimit(
	kind: BindEndpointKind,
): { readonly retryAfterMs: number } | undefined {
	const { bindStarts, bindPolls, bindGlobal } = rateLimiters();
	const limiter = kind === "start" ? bindStarts : bindPolls;
	const perCaller = limiter.consume(`${kind}:${callerAddress()}`);
	const total = bindGlobal.consume("all");
	if (perCaller.allowed && total.allowed) return undefined;
	return {
		retryAfterMs: Math.max(perCaller.retryAfterMs, total.retryAfterMs),
	};
}

/**
 * 构造 429 响应（带 `retry-after`，便于插件退避而不是立刻重试）。
 *
 * @param retryAfterMs - 需要等待的毫秒数。
 * @returns 429 响应。
 */
export function rateLimitedResponse(retryAfterMs: number): Response {
	const seconds = retryAfterSeconds(retryAfterMs);
	return apiJson({ error: "rate_limited", retryAfter: seconds }, 429, {
		"retry-after": String(seconds),
	});
}
