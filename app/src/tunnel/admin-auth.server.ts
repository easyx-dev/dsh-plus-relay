/**
 * 隧道第 ③ 层认证：在 Nitro 中间件里校验管理端登录态。
 *
 * ## 为什么不直接复用 TanStack Start 的中间件
 *
 * `adminAuthGuard` / `adminPermGuard` 是 TanStack Start 的 **request middleware**，
 * 只能挂在 Server Function 或路由上；隧道流量的分流发生在 Nitro 全局中间件里，
 * 那里没有 Start 的 middleware 上下文。因此这里直接做同一件事：
 * 读 Cookie → 校验 JWT → 确认是 admin。
 *
 * 复用 `resolveAdminAuthContext` 是为了保持「谁是管理员」这一判断的单一事实来源；
 * 它抛出的 `AdminAuthError` 在这里被翻译成 `undefined`（未通过），
 * 因为隧道侧只关心「能不能放行」，不关心失败原因。
 */

import { COOKIE_NAMES } from "#/constants/cookie-names";
import { resolveAdminAuthContext } from "#/middleware/admin-auth.server";
import { logger } from "#/shared-services/logger";

/** 从 Cookie 头里解析出指定名字的值。 */
function readCookie(
	cookieHeader: string | null,
	name: string,
): string | undefined {
	if (cookieHeader === null) return undefined;
	for (const part of cookieHeader.split(";")) {
		const eq = part.indexOf("=");
		if (eq === -1) continue;
		if (part.slice(0, eq).trim() !== name) continue;
		const value = part.slice(eq + 1).trim();
		return value === "" ? undefined : value;
	}
	return undefined;
}

/** 通过认证的管理员摘要。 */
export interface TunnelAdmin {
	readonly userId: string;
	readonly username: string;
}

/**
 * 校验管理端 Cookie。
 *
 * @param cookieHeader - 原始 `Cookie` 请求头。
 * @returns 通过认证的管理员，或 undefined。
 */
export async function verifyAdminCookie(
	cookieHeader: string | null,
): Promise<TunnelAdmin | undefined> {
	const token = readCookie(cookieHeader, COOKIE_NAMES.ADMIN_TOKEN);
	if (token === undefined) return undefined;

	try {
		const context = await resolveAdminAuthContext(token);
		return { userId: context.user.id, username: context.user.username };
	} catch (error) {
		// 未登录/过期/无权限都归为「未通过」；只有意外错误才记日志，
		// 否则正常的一次过期就会刷一条 error。
		if (isAuthRejection(error)) return undefined;
		logger.warn({ err: error }, "隧道访问认证出现意外错误");
		return undefined;
	}
}

/** 判断是否为预期的鉴权拒绝（而非代码缺陷）。 */
function isAuthRejection(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		(error as { name?: unknown }).name === "AdminAuthError"
	);
}
