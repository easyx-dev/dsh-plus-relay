/**
 * 客户端鉴权核心逻辑（仅服务端）：
 * 校验 token 并返回用户上下文，供 client-auth 中间件 guard 回调调用
 * 本文件仅服务端加载，客户端构建经 import-protection 拦截，不会泄漏
 */

import { getRequestHeader } from "@tanstack/react-start/server";
import {
	type ClientAuthContext,
	ClientAuthError,
} from "#/middleware/client-auth";
import { getClientUserForAuth } from "#/services/client-auth/client-auth.server";
import { jwt } from "#/shared-services/jwt";

/**
 * 从 `Authorization: Bearer <token>` 头值里取出 token。
 *
 * 纯函数，便于单测；大小写不敏感（HTTP 头值里 `Bearer`/`bearer` 都合法）。
 *
 * @param header - `Authorization` 头的原始值。
 * @returns token，或 undefined（头缺失／格式不符／token 为空）。
 */
export function parseBearerToken(
	header: string | null | undefined,
): string | undefined {
	if (header === null || header === undefined) return undefined;
	const match = /^Bearer\s+(.+)$/iu.exec(header.trim());
	const token = match?.[1]?.trim();
	return token === undefined || token === "" ? undefined : token;
}

/**
 * 取当前请求的客户端登录 token：**只从 `Authorization` 头读**。
 *
 * ## 为什么这里没有 cookie 回退
 *
 * 登录态完全由前端持有（localStorage），每个请求经
 * `installClientAuthFetch()` 注入 header。服务端**不再设置** `client_token`
 * cookie —— 早先那套已被 header 模型取代，留着回退分支只会让"凭据从哪来"
 * 多一条永不触发的路径。
 *
 * 注意与**隧道传输凭据**区分：`/d/<id>/` 那一跳确实用 cookie
 * （浏览器无法给 `<script>` / `<link>` / `WebSocket` 加 header），
 * 但那是 `dsh_device_pass`，由一次性票据换取、绑定到单台设备，
 * 见 `#/tunnel/device-ticket.server`。它不是登录态，因此不走这里。
 *
 * @returns token，或 undefined。
 */
export function readClientToken(): string | undefined {
	return parseBearerToken(getRequestHeader("authorization"));
}

/**
 * 客户端鉴权核心逻辑：校验 token 并返回用户上下文
 * 不涉及 Cookie 读取，由中间件层传入
 */
export async function resolveClientAuthContext(
	token: string | undefined,
): Promise<ClientAuthContext> {
	if (!token) {
		throw new ClientAuthError("请先登录", 401);
	}

	const payload = await jwt.verifyToken(token);
	if (payload?.userType !== "client") {
		throw new ClientAuthError("无效的用户身份", 401);
	}

	const result = await getClientUserForAuth(payload.userId);
	if (!result.success) {
		if (result.reason === "not_found") {
			throw new ClientAuthError("用户不存在", 401);
		}
		throw new ClientAuthError("账号已被禁用", 403);
	}

	return {
		userId: result.id,
		username: result.username,
		email: result.email,
		rolePermissions: result.rolePermissions,
	};
}
