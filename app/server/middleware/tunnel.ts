/**
 * 隧道 HTTP 代理中间件：把 `/d/<deviceId>/…` 上的普通请求转发到目标机。
 *
 * ## 只认一个命名空间：`/d/<id>`
 *
 * relay 只保留 `/d/<deviceId>/…` 作为隧道流量；其余路径（页面、Server Route、
 * 插件端点、静态资源、`/health`）一律放行给 relay 自己的处理链。
 *
 * ## 数据面是 frp
 *
 * 传输交给 frp（见 docs/08-frp-数据面方案.md）：本中间件只做「认证 → 剥前缀 →
 * 转发到 frps vhost」这一段，不再自建任何协议。WebSocket 由
 * `server/routes/d/[id]/[...rest].ts` 处理（中间件无法接管 socket）。
 *
 * ## 三条硬约束
 *
 * 1. **剥掉挂载前缀** —— DSH 只认 origin-root 路由
 * 2. **丢弃浏览器 cookie** —— relay 的登录态不该进目标机
 * 3. **无隧道区分 503/404** —— 离线给 503（稍后可能恢复），未注册给 404
 */

import { defineHandler } from "nitro";
import { getRequestIP } from "h3";
import { parseDevicePath } from "#/tunnel/host";
import { isWebSocketUpgrade } from "#/tunnel/infrastructure";
import { isDeviceFresh } from "#/tunnel/frp-hooks.server";
import { proxyToFrp } from "#/tunnel/frp-proxy.server";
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

	// 在线状态由心跳判定（不是「注册表里有连接」）。设备必须已注册且最近有心跳，
	// 否则一律按离线/未知处理——避免把请求打给一个不存在或已死的代理
	// （frps 会返回它自己的 404 页，症状难查）。
	const known = await getDevice(device.deviceId);
	if (known === undefined) {
		logger.info({ path: url.pathname, user: actor }, "未知设备：返回 404");
		return new Response("not found", {
			status: 404,
			headers: {
				"content-type": "text/plain; charset=utf-8",
				"cache-control": "no-store",
			},
		});
	}
	if (!isDeviceFresh(device.deviceId)) {
		logger.info(
			{ deviceId: device.deviceId, path: url.pathname, user: actor },
			"frp 隧道离线：返回 503",
		);
		return new Response("tunnel is offline", {
			status: 503,
			headers: {
				"content-type": "text/plain; charset=utf-8",
				"retry-after": "5",
			},
		});
	}

	try {
		return await proxyToFrp(event.req, {
			path: `${device.rest}${url.search}`,
			deviceId: device.deviceId,
		});
	} catch (error) {
		logger.error(
			{ deviceId: device.deviceId, path: url.pathname, err: error },
			"frp 转发失败",
		);
		return new Response("tunnel request failed", {
			status: 502,
			headers: { "content-type": "text/plain; charset=utf-8" },
		});
	}
});
