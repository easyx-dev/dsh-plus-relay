/**
 * frp WebSocket bridge tests: the handshake headers that make an upgrade an
 * upgrade.
 *
 * The bug these guard is easy to reintroduce: stripping `connection`/`upgrade`
 * as hop-by-hop headers while building the outbound request turns the upgrade
 * into a plain GET, and frps answers 200/426 instead of 101. The symptom is
 * "the GUI never connects" with nothing obviously wrong in the relay logs.
 */

import { createServer } from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { upgradeToFrp } from "../frp-proxy.server";

const servers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of servers.splice(0)) await close();
});

describe("upgradeToFrp", () => {
	it("sends the handshake headers that make it an upgrade", async () => {
		// A raw TCP listener so the exact bytes are observable. If the bridge ever
		// stops writing `connection: Upgrade` / `upgrade: websocket`, frps sees a
		// plain GET and answers 200/426 — which is exactly what happened once.
		let received = "";
		const server = createNetServer((socket: Socket) => {
			socket.on("data", (chunk: Buffer) => {
				received += chunk.toString("latin1");
				if (received.includes("\r\n\r\n")) {
					// Answer 101 so the bridge resolves instead of waiting.
					socket.write(
						"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
					);
				}
			});
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		servers.push(
			() =>
				new Promise<void>((resolve) => {
					// The client socket stays open after 101; close() alone would hang.
					server.close(() => resolve());
					server.unref();
				}),
		);
		const port = (server.address() as { port: number }).port;

		const outcome = await upgradeToFrp(
			"/api/remote.mux",
			"dev-1",
			new Headers(),
			{
				host: "127.0.0.1",
				port,
			},
		);
		if (outcome.kind === "upgraded") outcome.socket.destroy();
		expect(outcome.kind).toBe("upgraded");
		const lower = received.toLowerCase();
		expect(lower).toContain("connection: upgrade");
		expect(lower).toContain("upgrade: websocket");
		// frps routes by Host, so the device virtual domain must be present.
		expect(lower).toContain("host: dev-1.relay-internal");
	});

	it("resolves with an error when the peer is unreachable", async () => {
		// 前提是「目标端口上没有东西在听」。
		//
		// ⚠️ 不能假设 8080 一定空闲：`FRP_VHOST_PORT` 默认就是它，而开发机常常
		// 正跑着一个 frps（本地开发隧道时必然如此）。那种情况下本用例会连上真实
		// frps、拿到 `refused` 而不是 `error`，失败原因与实现毫无关系。
		//
		// 因此这里先占一个真正的空闲端口，再在**独立的模块实例**里把它当作
		// vhost 目标——保证「不可达」是构造出来的，而不是碰运气。
		const probe = createNetServer();
		await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
		const address = probe.address();
		if (address === null || typeof address === "string")
			throw new Error("could not reserve a port");
		const port = address.port;
		await new Promise<void>((resolve) => probe.close(() => resolve()));

		vi.resetModules();
		vi.stubEnv("FRP_VHOST_HOST", "127.0.0.1");
		vi.stubEnv("FRP_VHOST_PORT", String(port));
		try {
			const fresh = await import("../frp-proxy.server");
			const outcome = await fresh.upgradeToFrp(
				"/api/remote.mux",
				"dev-1",
				new Headers(),
			);
			expect(outcome.kind).toBe("error");
		} finally {
			vi.unstubAllEnvs();
			vi.resetModules();
		}
	});

	it("reports a refused upgrade instead of hanging", async () => {
		// A plain HTTP server that never upgrades: the bridge must surface the
		// status so the route can pass it through, not wait forever.
		const server = createServer((_req, res) => {
			res.writeHead(426, { "content-type": "text/plain" });
			res.end("upgrade required");
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		servers.push(
			() => new Promise<void>((resolve) => server.close(() => resolve())),
		);
		const port = (server.address() as { port: number }).port;

		const outcome = await upgradeToFrp(
			"/api/remote.mux",
			"dev-1",
			new Headers(),
			{
				host: "127.0.0.1",
				port,
			},
		);
		expect(outcome.kind).toBe("refused");
	});
});
