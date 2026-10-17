/**
 * 隧道 HTTP 代理中间件：把隧道域名上的普通请求转发进隧道。
 *
 * ## 只处理普通 HTTP，WebSocket 由专门的路由处理
 *
 * 中间件返回 `Response`，无法接管 socket，因此浏览器的 WebSocket 升级由
 * `server/routes/api/remote.mux.ts` 处理（DSH 的 WS 路径是固定且已知的）。
 * 这样职责清晰：中间件管请求/响应，WS 路由管升级。
 *
 * ## 三条硬约束
 *
 * 1. **`Host` 原样转发** —— DSH 的 cookie 绑定 authority，改写即认证断裂
 * 2. **`Set-Cookie` 按 `\n` 拆成多条** —— 否则浏览器只认到第一条
 * 3. **无隧道返回 503** —— 不能挂起，挂起会表现成「一直加载」，掩盖真实原因
 */

import { defineHandler } from "nitro";
import { getRequestIP } from "h3";
import { tunnelRegistry } from "#/tunnel/registry";
import { isTunnelCandidate } from "#/tunnel/host";
import { proxyRequest, toBodyInit } from "#/tunnel/proxy";
import { verifyAdminCookie } from "#/tunnel/admin-auth.server";
import { logger } from "#/shared-services/logger";

export default defineHandler(async (event) => {
	const host = event.req.headers.get("host") ?? "";
	if (!isTunnelCandidate(host)) return;

	const tunnel = tunnelRegistry().findByHost(host);
	// 不是已注册的隧道 authority：交给管理界面（SSR）处理。
	if (tunnel === undefined) return;

	const url = new URL(event.req.url);
	const ip = getRequestIP(event, { xForwardedFor: true }) ?? "unknown";

	// 第 ③ 层：浏览器访问认证。未登录时把请求挡在隧道之外。
	const admin = await verifyAdminCookie(event.req.headers.get("cookie"));
	if (admin === undefined) {
		logger.info({ host, path: url.pathname, ip }, "隧道访问被拒：未通过 relay 认证");
		// 用 302 跳到管理端登录，而不是 401：这是浏览器访问，重定向才能让人登录。
		const loginBase = process.env.RELAY_ADMIN_ORIGIN?.trim() ?? "";
		const target = `${loginBase}/admin/login`;
		return new Response(null, {
			status: 302,
			headers: { location: target, "cache-control": "no-store" },
		});
	}

	if (tunnel.session.isClosed) {
		return new Response("tunnel is closing", { status: 503, headers: { "retry-after": "1" } });
	}

	try {
		const response = await proxyRequest(tunnel.session, event.req, event.req.signal);
		logger.debug(
			{ host, method: event.req.method, path: url.pathname, status: response.status, user: admin.username },
			"隧道请求完成",
		);
		return new Response(toBodyInit(response.body), {
			status: response.status,
			headers: response.headers,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.error({ host, path: url.pathname, err: error }, "隧道请求失败");
		return new Response(`tunnel request failed: ${message}`, {
			status: 502,
			headers: { "content-type": "text/plain; charset=utf-8" },
		});
	}
});
