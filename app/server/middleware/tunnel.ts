/**
 * 隧道 HTTP 代理中间件：把 `/d/<deviceId>/…` 上的普通请求转发进对应隧道。
 *
 * ## 只认一个命名空间：`/d/<id>`
 *
 * relay 只保留 `/d/<deviceId>/…` 作为隧道流量；其余路径（页面、Server Route、
 * 插件端点、静态资源、`/health`）一律放行给 relay 自己的处理链。早期版本用
 * 「不在 `/dsh_relay` 前缀下就算隧道」，那会把 relay 的应用挤到前缀里，也
 * 制造了资源前缀与路由前缀的耦合；现在两者都不需要了。
 *
 * ## 只处理普通 HTTP，WebSocket 由路由处理
 *
 * 中间件返回 `Response`，无法接管 socket；升级请求在这里直接放行，交给
 * `server/routes/tunnel.ts`（插件接入）与 `server/routes/d/[id]/[...rest].ts`
 * （DSH 的 mux）。两者都是 Nitro 文件路由，不再需要中间件分发。
 *
 * ## 四条硬约束
 *
 * 1. **`Host` 原样转发** —— DSH 的 cookie 绑定 authority，改写即认证断裂
 * 2. **剥掉挂载前缀** —— DSH 只认 origin-root 路由
 * 3. **DSH cookie 由 relay 持有** —— 注入上游、剥除下游，浏览器不接触
 * 4. **无隧道区分 503/404** —— 离线给 503（稍后可能恢复），未注册给 404
 */

import { defineHandler } from "nitro";
import { getRequestIP } from "h3";
import { tunnelRegistry } from "#/tunnel/registry";
import { parseDevicePath } from "#/tunnel/host";
import { isWebSocketUpgrade } from "#/tunnel/infrastructure";
import { dshCookieFor, renewDshCookie } from "#/tunnel/dsh-session.server";
import { proxyRequestStream } from "#/tunnel/proxy";
import { verifyAdminCookie } from "#/tunnel/admin-auth.server";
import { getDevice } from "#/services/device/device.server";
import { logger } from "#/shared-services/logger";

/**
 * 未登录访问设备时跳转到管理端登录页，并带回原路径。
 *
 * 用 302 而不是 401：这是浏览器导航。`redirect` 在登录页由
 * `parseLoginRedirect` 再校验一次（开放重定向的另一道闸）。
 *
 * @param target - 原始站内路径（含查询串）。
 * @returns 形如 `/admin/login?redirect=%2Fd%2F<id>%2F` 的地址。
 */
function adminLoginTarget(target: string): string {
	return `/admin/login?redirect=${encodeURIComponent(target)}`;
}

export default defineHandler(async (event) => {
	// 升级请求交给 WebSocket 分发中间件：本中间件只做普通 HTTP 回灌。
	if (isWebSocketUpgrade(event.req)) return;

	const url = new URL(event.req.url);

	// 非设备路径：relay 自己的页面 / Server Route / 插件端点 / 静态资源。
	const device = parseDevicePath(url.pathname);
	if (device === undefined) return;

	const host = event.req.headers.get("host") ?? "";
	const ip = getRequestIP(event, { xForwardedFor: true }) ?? "unknown";

	// 裸挂载点 `/d/<id>` 必须重定向到带尾斜杠的形式：DSH 的 HTML 用
	// `<base href="./">`，文档 URL 不带尾斜杠时相对资源会解析到上一层。
	//
	// 注意这一步在鉴权**之前**：重定向必须保留查询串，否则查询参数会在这一步
	// 被丢掉（实测踩过）。
	if (!device.trailingSlash) {
		return new Response(null, {
			status: 302,
			headers: {
				location: `${url.pathname}/${url.search}`.replace(/\/\?/u, "/?"),
				"cache-control": "no-store",
			},
		});
	}

	// 第 ③ 层：浏览器访问认证。
	//
	// 单人部署下只有一种身份（管理端账号），隧道沿用同一个 `admin_token` cookie：
	// 这一跳要加载 DSH 自己的页面、静态资源与 mux WebSocket，浏览器无法给它们
	// 附加自定义 header，而 cookie 会被自动携带，正好覆盖这三类请求。
	//
	// 认证必须在查设备之前：否则「这个 relay 上有哪些设备」会成为无需登录
	// 即可探测的信息。
	const admin = await verifyAdminCookie(event.req.headers.get("cookie"));
	if (admin === undefined) {
		logger.info({ host, path: url.pathname, ip }, "隧道访问被拒：未登录");
		// 用 302 跳登录页而不是 401：这是浏览器导航，重定向才能让人登录，
		// 并带原路径以便登录后回到那台设备（登录页会再校验一次 redirect）。
		return new Response(null, {
			status: 302,
			headers: {
				location: adminLoginTarget(`${url.pathname}${url.search}`),
				"cache-control": "no-store",
			},
		});
	}

	const actor = `admin:${admin.username}`;

	const tunnel = tunnelRegistry().findByDevice(device.deviceId);
	if (tunnel === undefined) {
		// 没有在线隧道：区分「已注册的离线设备」与「根本不存在的设备」——
		// 前者 503（稍后可能恢复），后者 404（不泄露本 relay 有哪些设备）。
		const known = await getDevice(device.deviceId);
		if (known === undefined) {
			logger.info({ path: url.pathname, user: actor }, "未知设备：返回 404");
			return new Response("not found", {
				status: 404,
				headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
			});
		}
		logger.info(
			{ deviceId: device.deviceId, path: url.pathname, user: actor },
			"隧道离线：返回 503",
		);
		return new Response("tunnel is offline", {
			status: 503,
			headers: { "content-type": "text/plain; charset=utf-8", "retry-after": "5" },
		});
	}

	if (tunnel.session.isClosed) {
		return new Response("tunnel is closing", { status: 503, headers: { "retry-after": "1" } });
	}

	// relay 持有的 DSH 会话 cookie：由 relay 注入，浏览器永不接触。
	const dshCookie = await dshCookieFor(tunnel.session, device.deviceId, host);
	const target = {
		path: `${device.rest}${url.search}`,
		...(dshCookie === undefined ? {} : { dshCookie }),
	};

	try {
		const response = await proxyRequestStream(
			tunnel.session,
			event.req,
			target,
			event.req.signal,
			// 401 时换一份新 cookie 并重发一次。内部有冷却窗口，token 也失效时
			// 不会每个请求都去打上游（见 renewDshCookie 的说明）。
			{
				renewCookie: () =>
					renewDshCookie(tunnel.session, device.deviceId, host),
			},
		);

		logger.debug(
			{
				deviceId: device.deviceId,
				method: event.req.method,
				path: url.pathname,
				upstream: target.path,
				status: response.status,
				user: actor,
			},
			"隧道请求完成",
		);
		// 直接交出流：SSE / 终端这类长响应必须边到边推，不能等 done 再整体返回。
		return new Response(response.body, {
			status: response.status,
			headers: response.headers,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.error({ deviceId: device.deviceId, path: url.pathname, err: error }, "隧道请求失败");
		return new Response(`tunnel request failed: ${message}`, {
			status: 502,
			headers: { "content-type": "text/plain; charset=utf-8" },
		});
	}
});
