/**
 * 客户端认证 Server Function 包装器：获取当前用户、退出登录
 *
 * 登录态走 `Authorization: Bearer`（前端存 localStorage，请求时带上），
 * **不设 cookie** —— 见 `#/middleware/client-auth.server` 的 `readClientToken`
 * 注释里对「为什么隧道那一跳只能用凭据 cookie」的说明。
 */

import { createServerFn } from "@tanstack/react-start";
import { readClientToken } from "#/middleware/client-auth.server";
import { getCurrentClient } from "./client-auth.server";

/**
 * 获取当前客户端登录用户信息。
 *
 * 从 `Authorization` 头（或回退的传输凭据 cookie）读 token，
 * 解析 JWT 后查数据库（带内存缓存）返回用户信息。
 *
 * @returns 用户信息；未登录或 token 无效时为 null。
 */
export const getCurrentClientSFn = createServerFn({ method: "GET" }).handler(
	async () => getCurrentClient(readClientToken()),
);

/**
 * 客户端退出登录。
 *
 * **无服务端状态可清**：登录态存在浏览器本地，由前端自行删除；
 * 这里保留该 SFn 是为了让调用方语义完整（并留出将来做服务端吊销的位置）。
 */
export const clientLogoutSFn = createServerFn({ method: "POST" }).handler(
	async () => ({ success: true }),
);
