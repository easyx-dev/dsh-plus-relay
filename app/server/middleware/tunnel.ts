/**
 * 隧道 HTTP 代理中间件：把隧道域名上的普通请求转发进隧道。
 *
 * ## 只处理普通 HTTP，WebSocket 由专门的路由处理
 *
 * 中间件返回 `Response`，无法接管 socket，因此浏览器的 WebSocket 升级由
 * `server/routes/api/remote.mux.ts` 处理（DSH 的 WS 路径是固定且已知的）。
 * 职责清晰：中间件管请求/响应，WS 路由管升级。
 *
 * ## 三条硬约束
 *
 * 1. **`Host` 原样转发** —— DSH 的 cookie 绑定 authority，改写即认证断裂
 * 2. **`Set-Cookie` 按 `\n` 拆成多条** —— 否则浏览器只认到第一条
 * 3. **无隧道返回 503** —— 不能挂起，挂起会表现成「一直加载」，掩盖真实原因
 *
 * ## 为什么按角色分流而不是「查不到就放行」
 *
 * 早期实现是「查不到在线隧道就交给管理端 SSR」，实测导致**任意 Host 都能拿到
 * 管理端页面**——把域名解析到 relay IP 即可访问管理 UI（见 docs/03 第 2c 步）。
 * 因此这里改成显式三态：`admin` 放行、`tunnel` 走隧道（离线给 503）、
 * `unknown` 一律 404。
 */

import { defineHandler } from "nitro";
import { getRequestIP } from "h3";
import { tunnelRegistry } from "#/tunnel/registry";
import { classifyHost } from "#/tunnel/host";
import { isInfrastructurePath, isWebSocketUpgrade } from "#/tunnel/infrastructure";
import { proxyRequest, toBodyInit } from "#/tunnel/proxy";
import { verifyAdminCookie } from "#/tunnel/admin-auth.server";
import { isRegisteredHost } from "#/services/tunnel/tunnel-device.server";
import { logger } from "#/shared-services/logger";

/** 拼装登录页地址；未配置管理端 origin 时退回相对路径。 */
function loginTarget(): string {
	const base = process.env.RELAY_ADMIN_ORIGIN?.trim() ?? "";
	return `${base}/admin/login`;
}

export default defineHandler(async (event) => {
	const url = new URL(event.req.url);

	// 基础设施端点无条件放行：healthcheck 用 loopback + 无 Cookie 调用，
	// 若按隧道逻辑处理会被重定向，容器即被判为不健康（实测踩过）。
	if (isInfrastructurePath(url.pathname)) return;

	// **WebSocket 升级必须放行**：本中间件是全局的，也会看到升级请求。
	// 若不跳过，它会把 `/api/remote.mux` 当成普通 GET 代理进隧道，
	// 于是真实升级永远到不了 WS 路由 —— 症状是浏览器「一直显示连接中」
	// （实测：relay 日志出现 "/api/remote.mux 隧道请求失败"）。
	// WS 升级由 server/routes/api/remote.mux.ts 独占处理。
	if (isWebSocketUpgrade(event.req)) return;

	const host = event.req.headers.get("host") ?? "";
	const role = classifyHost(host);

	// 管理端流量：交给 fsdx 自己处理。
	if (role === "admin") return;

	// 不是本 relay 认识的域名：不要泄露管理端页面。
	if (role === "unknown") {
		return new Response("not found", {
			status: 404,
			headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
		});
	}

	const ip = getRequestIP(event, { xForwardedFor: true }) ?? "unknown";

	// 第 ③ 层：浏览器访问认证。未登录时把请求挡在隧道之外。
	// 注意先认证再查隧道：否则「哪些域名已注册」会成为无需登录即可探测的信息。
	const admin = await verifyAdminCookie(event.req.headers.get("cookie"));
	if (admin === undefined) {
		logger.info({ host, path: url.pathname, ip }, "隧道访问被拒：未通过 relay 认证");
		// 用 302 跳到管理端登录，而不是 401：这是浏览器访问，重定向才能让人登录。
		return new Response(null, {
			status: 302,
			headers: { location: loginTarget(), "cache-control": "no-store" },
		});
	}

	const tunnel = tunnelRegistry().findByHost(host);
	if (tunnel === undefined) {
		// authority 是隧道域名，但没有在线隧道：区分「已注册的离线设备」与
		// 「根本不是本 relay 的域名」——前者 503（稍后可能恢复），
		// 后者 404（不泄露本 relay 服务哪些域名）。
		const registered = await isRegisteredHost(host);
		if (!registered) {
			logger.info({ host, path: url.pathname }, "未知域名：返回 404");
			return new Response("not found", {
				status: 404,
				headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
			});
		}
		logger.info({ host, path: url.pathname, user: admin.username }, "隧道离线：返回 503");
		return new Response("tunnel is offline", {
			status: 503,
			headers: { "content-type": "text/plain; charset=utf-8", "retry-after": "5" },
		});
	}

	if (tunnel.session.isClosed) {
		return new Response("tunnel is closing", { status: 503, headers: { "retry-after": "1" } });
	}

	try {
		const response = await proxyRequest(tunnel.session, event.req, event.req.signal);
		logger.debug(
			{
				host,
				method: event.req.method,
				path: url.pathname,
				status: response.status,
				user: admin.username,
			},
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
