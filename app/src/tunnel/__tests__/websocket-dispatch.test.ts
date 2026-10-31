/**
 * WebSocket 端点分发判定的单测。
 *
 * 分发本身在 `server/middleware/websocket.ts`；这里只锁路径判定，避免中间件
 * 与 `src/tunnel/websocket/*` 之间的映射漂移。
 */
import { describe, expect, it } from "vitest";
import { websocketEndpointFor } from "../websocket/endpoint";

describe("websocketEndpointFor", () => {
	it("命中插件隧道端点", () => {
		expect(websocketEndpointFor("/tunnel")).toBe("tunnel");
	});

	it("命中浏览器 mux 端点（任意设备 id）", () => {
		expect(websocketEndpointFor("/d/abc/api/remote.mux")).toBe("remote-mux");
		expect(
			websocketEndpointFor(
				"/d/00000000-0000-0000-0000-000000000000/api/remote.mux",
			),
		).toBe("remote-mux");
	});

	it("同设备下的其它路径不算 WS 端点", () => {
		expect(websocketEndpointFor("/d/abc/api/other")).toBeUndefined();
		expect(websocketEndpointFor("/d/abc/")).toBeUndefined();
	});

	it("普通路径不命中", () => {
		for (const pathname of ["/", "/login", "/api/tunnel/bind/start", "/d"]) {
			expect(websocketEndpointFor(pathname)).toBeUndefined();
		}
	});
});
