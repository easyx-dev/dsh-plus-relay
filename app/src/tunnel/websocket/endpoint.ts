/**
 * 两条 WebSocket 端点的路径判定（纯函数，供分发中间件与单测共用）。
 *
 * 路径被外部写死、不能改：插件连 `/tunnel`；DSH 浏览器连
 * `/d/<deviceId>/api/remote.mux`。
 */
import { parseDevicePath } from "#/tunnel/host";

/** 已登记的 WebSocket 端点。 */
export type WebSocketEndpoint = "tunnel" | "remote-mux";

/**
 * 判断一个请求路径属于哪条 WebSocket 端点。
 *
 * @param pathname - 请求路径（不含查询串）。
 * @returns 命中的端点；未命中时为 undefined。
 */
export function websocketEndpointFor(
	pathname: string,
): WebSocketEndpoint | undefined {
	if (pathname === "/tunnel") return "tunnel";
	if (parseDevicePath(pathname)?.rest === "/api/remote.mux")
		return "remote-mux";
	return undefined;
}
