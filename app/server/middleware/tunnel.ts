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
 * ## 旧前缀只做兼容跳转
 *
 * 存量链接可能仍是 `/dsh_relay/...`：这里 301/308 到去掉前缀的新地址，一个
 * 版本后连同 `LEGACY_ADMIN_BASE` 一起删除。
 *
 * ## 只处理普通 HTTP，WebSocket 由 websocket.ts 处理
 *
 * 中间件返回 `Response`，无法接管 socket；升级请求在这里直接放行，交给
 * `server/middleware/websocket.ts` 按路径分发到 `src/tunnel/websocket/*`。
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
import { legacyAdminRedirect, parseDevicePath } from "#/tunnel/host";
import { isWebSocketUpgrade } from "#/tunnel/infrastructure";
import { dshCookieFor, renewDshCookie } from "#/tunnel/dsh-session.server";
import { proxyRequest, toBodyInit } from "#/tunnel/proxy";
import { verifyAdminCookie } from "#/tunnel/admin-auth.server";
import {
	DEVICE_PASS_COOKIE,
	DEVICE_PASS_TTL_MS,
	issueDevicePass,
	readDevicePass,
	redeemDeviceTicket,
	verifyDevicePass,
} from "#/tunnel/device-ticket.server";
import { getDevice } from "#/services/tunnel/tunnel-device.server";
import { logger } from "#/shared-services/logger";
import { isCookieSecure } from "#/utils/cookie-secure";

/**
 * 登录页地址：把用户送到客户端登录页，并带上回跳目的地。
 *
 * 客户端登录页与管理端登录页是两个页面（两套用户体系），
 * 隧道访问用的是**客户端**账号。
 *
 * @param redirectTo - 登录后要回到的路径。
 * @returns 形如 `/login?redirect=%2Fd%2F<id>%2F` 的地址。
 */
function loginTarget(redirectTo?: string): string {
	const base = "/login";
	if (redirectTo === undefined || redirectTo === "") return base;
	return `${base}?redirect=${encodeURIComponent(redirectTo)}`;
}

/**
 * 构造传输凭据的 Set-Cookie 值。
 *
 * 这是本方案里唯一的 cookie，且它**不是登录态**：只对签发给它的那一台设备有效、
 * 半小时过期、`HttpOnly`（前端无需读它）。登录态仍走 `Authorization` header。
 *
 * @param pass - 票据兑换出的明文凭据。
 * @returns `Set-Cookie` 头值。
 */
function devicePassCookie(pass: string): string {
	// 复用管理端同款安全开关：HTTPS 部署下必须带 Secure，
	// 否则凭据会在明文回源时被发出（见 docs/08 的上线约束）。
	const secure = isCookieSecure() ? "; Secure" : "";
	return `${DEVICE_PASS_COOKIE}=${pass}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${String(
		Math.floor(DEVICE_PASS_TTL_MS / 1000),
	)}${secure}`;
}

export default defineHandler(async (event) => {
	// 升级请求交给 WebSocket 分发中间件：本中间件只做普通 HTTP 回灌。
	if (isWebSocketUpgrade(event.req)) return;

	const url = new URL(event.req.url);

	// 旧前缀兼容：去掉 `/dsh_relay` 后 301/308，保留方法与查询串。
	const legacy = legacyAdminRedirect(url, event.req.method);
	if (legacy !== undefined) {
		return new Response(null, {
			status: legacy.status,
			headers: { location: legacy.location, "cache-control": "no-store" },
		});
	}

	// 非设备路径：relay 自己的页面 / Server Route / 插件端点 / 静态资源。
	const device = parseDevicePath(url.pathname);
	if (device === undefined) return;

	const host = event.req.headers.get("host") ?? "";
	const ip = getRequestIP(event, { xForwardedFor: true }) ?? "unknown";

	// 裸挂载点 `/d/<id>` 必须重定向到带尾斜杠的形式：DSH 的 HTML 用
	// `<base href="./">`，文档 URL 不带尾斜杠时相对资源会解析到上一层。
	//
	// 注意这一步在鉴权**之前**：重定向必须保留查询串，否则 `?t=<票据>`
	// 会在这一步丢掉，用户被踢回登录页（实测踩过）。
	if (!device.trailingSlash) {
		return new Response(null, {
			status: 302,
			headers: {
				location: `${url.pathname}/${url.search}`.replace(/\/\?/u, "/?"),
				"cache-control": "no-store",
			},
		});
	}

	// 第 ③ 层：浏览器访问认证。未登录时把请求挡在隧道之外。
	//
	// 两条并行的通过方式（先认证再查设备，否则「有哪些设备」会成为无需登录
	// 即可探测的信息）：
	//
	//   ① 管理员（`admin_token` cookie）—— 超管可访问全部设备。
	//   ② 客户端（一次性 URL 票据 → 绑定该设备的传输凭据 cookie）。
	//      登录态本身走 `Authorization: Bearer`（见 client-auth.ts），
	//      但这一跳要加载 DSH 自己的页面/资源/mux，浏览器无法带 header，
	//      因此由票据换一份**窄作用域**凭据来承载。
	const admin = await verifyAdminCookie(event.req.headers.get("cookie"));
	const cookieHeader = event.req.headers.get("cookie");

	// 票据兑换：URL 里带 `?t=` 时先兑换成 cookie，再 302 到干净 URL。
	// 这样票据不会留在地址栏/历史里被再次使用（它本来就是一次性的）。
	const ticket = url.searchParams.get("t");
	if (admin === undefined && ticket !== null && ticket !== "") {
		const redeemed = redeemDeviceTicket(ticket);
		if (redeemed !== undefined && redeemed.deviceId === device.deviceId) {
			const pass = issueDevicePass(redeemed.deviceId, redeemed.userId);
			const clean = new URL(url);
			clean.searchParams.delete("t");
			logger.info(
				{ deviceId: device.deviceId, userId: redeemed.userId, ip },
				"隧道访问票据兑换成功",
			);
			return new Response(null, {
				status: 302,
				headers: {
					location: `${clean.pathname}${clean.search}`,
					"set-cookie": devicePassCookie(pass),
					"cache-control": "no-store",
				},
			});
		}
		logger.warn(
			{ deviceId: device.deviceId, ip },
			"隧道访问票据无效或与设备不匹配",
		);
	}

	// 传输凭据（cookie）：只对签发给它的那台设备有效。
	const pass = readDevicePass(cookieHeader);
	const passedDevice =
		admin !== undefined
			? undefined
			: pass !== undefined && verifyDevicePass(pass, device.deviceId)
				? device.deviceId
				: undefined;

	if (admin === undefined && passedDevice === undefined) {
		logger.info({ host, path: url.pathname, ip }, "隧道访问被拒：未通过 relay 认证");
		// 用 302 跳到登录页，而不是 401：这是浏览器访问，重定向才能让人登录。
		// 同源部署下相对路径即可，无需知道对外域名。
		//
		// 带上原路径：用户尚未登录时打开设备链接，登录后应回到那台设备。
		return new Response(null, {
			status: 302,
			headers: {
				location: loginTarget(`${url.pathname}${url.search}`),
				"cache-control": "no-store",
			},
		});
	}

	// 记录访问者身份，用于日志与审计。
	// 走到这里必然二者之一非空（上面已拦下都不满足的情况）；
	// 用 deviceId 前缀标识客户端访问者：既能在日志里区分不同人，又不泄露用户 id。
	const actor =
		admin !== undefined
			? `admin:${admin.username}`
			: `client@${device.deviceId.slice(0, 8)}`;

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
		const response = await proxyRequest(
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
		return new Response(toBodyInit(response.body), {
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
