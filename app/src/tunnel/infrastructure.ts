/**
 * relay 基础设施端点与升级请求判定。
 *
 * `/health` 会被 Docker HEALTHCHECK 以 loopback + 无 Cookie 调用；任何按路径
 * 或按认证分流的中间件都必须放行它，否则健康检查会被重定向、容器被判不健康。
 *
 * 隧道流量只认 `/d/<id>` 之后，不再需要「relay 自有端点白名单」：非 `/d` 路径
 * 天然不会被隧道中间件接管。真正需要跨模块共享的判定只剩 `isWebSocketUpgrade`。
 */

/** 永不按路径/认证分流的基础设施路径。 */
export const INFRASTRUCTURE_PATHS: ReadonlySet<string> = new Set(["/health"]);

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
 * ## 为什么 HTTP 中间件必须跳过它
 *
 * Nitro 的全局中间件对**所有**请求运行，包括升级请求。若隧道 HTTP 中间件
 * 不跳过升级，它会把设备 mux 路径当成普通 GET 代理进隧道，于是真实的 101
 * 握手永远到不了 WebSocket 路由（`server/routes/tunnel.ts` 与
 * `server/routes/d/[id]/[...rest].ts`）。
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
