/**
 * WebSocket 升级分发：Nitro 侧唯一的 socket 入口。
 *
 * ## 为什么不是路由
 *
 * h3 的 `defineWebSocketHandler(hooks)` 本质上是一个普通 handler：升级请求时
 * 返回 `426 Response` 并把 hooks 挂在响应上；Nitro 的 node preset 在 `upgrade`
 * 事件后走完整 fetch 链，再用 `resolveWebsocketHooks()` 读取 `res.crossws`。
 * 因此这里不需要注册 Nitro 路由，只要在中间件里把两条固定路径分发给 hooks。
 *
 * ## 为什么必须在 Nitro 而不是 Start
 *
 * hooks 必须由 Nitro fetch 栈里的 handler 返回；Start 的 SSR 在 dev 下由 worker
 * 承载，响应跨边界会丢掉 `crossws` 属性。Start 的文件路由也只声明 HTTP 方法。
 *
 * ## 顺序
 *
 * 全局中间件按文件名排序执行（security → tunnel → websocket）。`tunnel.ts`
 * 对升级请求直接放行，所以升级一定能到这里。
 */
import { defineHandler } from "nitro";
import { isWebSocketUpgrade } from "#/tunnel/infrastructure";
import { websocketEndpointFor } from "#/tunnel/websocket/endpoint";
import remoteMuxSocket from "#/tunnel/websocket/remote-mux";
import tunnelSocket from "#/tunnel/websocket/tunnel";

export default defineHandler((event) => {
	if (!isWebSocketUpgrade(event.req)) return;

	const endpoint = websocketEndpointFor(new URL(event.req.url).pathname);
	if (endpoint === "tunnel") return tunnelSocket(event);
	if (endpoint === "remote-mux") return remoteMuxSocket(event);
});
