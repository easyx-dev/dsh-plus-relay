/**
 * relay 自身的基础设施端点：这些路径不是用户流量，任何按 Host 分流的逻辑都必须放行。
 *
 * ## 为什么需要单独一个模块
 *
 * `/health` 会被 Docker 的 `HEALTHCHECK` 以 `http://localhost:3000/health` 调用，
 * 此时 Host 是 loopback、不带认证 Cookie。若按隧道逻辑处理，它会被重定向到登录页
 * （302），而 healthcheck 命令判定 `!r.ok` 即失败——容器会被标记为不健康。
 *
 * 这个端点必须在**每一个**按 Host 分流的中间件里豁免，因此清单只在这里定义一次，
 * 避免两处各写一份而漂移（这正是本文件诞生的原因：security 与 tunnel 曾各自处理，
 * 结果 tunnel 漏了豁免）。
 */

/** 永不按 Host/认证分流的路径。 */
export const INFRASTRUCTURE_PATHS: ReadonlySet<string> = new Set([
	"/health",
	"/metrics",
]);

/**
 * 判断是否为基础设施路径。
 *
 * @param pathname - 请求路径。
 * @returns 是否应无条件放行。
 */
export function isInfrastructurePath(pathname: string): boolean {
	return INFRASTRUCTURE_PATHS.has(pathname);
}

/**
 * 判断是否为 WebSocket 升级请求。
 *
 * ## 为什么全局 HTTP 中间件必须跳过它
 *
 * Nitro 的全局中间件对**所有**请求运行，包括升级请求。若隧道 HTTP 中间件
 * 不跳过升级，它会把浏览器的 `/api/remote.mux` 当成普通 GET 代理进隧道，
 * 于是真实的 101 握手永远到不了 WS 路由（`server/routes/api/remote.mux.ts`）。
 *
 * 症状极具误导性：浏览器只是「一直显示连接中」，而 relay 日志里出现的是
 * `/api/remote.mux 隧道请求失败`——看起来像隧道坏了，实际是两条路径打架。
 * 这是端到端验证才发现的（见 docs/03 第 2a 步补充）。
 *
 * @param request - 请求对象。
 * @returns 是否为升级请求。
 */
export function isWebSocketUpgrade(request: Request): boolean {
	// `Connection` 是逗号分隔的令牌列表（"keep-alive, Upgrade"）。
	const connection = request.headers.get("connection") ?? "";
	const hasUpgradeToken = connection
		.split(",")
		.some((token) => token.trim().toLowerCase() === "upgrade");
	if (!hasUpgradeToken) return false;
	// `Upgrade` 也应存在；只认 websocket（本 relay 只服务这一类）。
	return (
		(request.headers.get("upgrade") ?? "").trim().toLowerCase() === "websocket"
	);
}
