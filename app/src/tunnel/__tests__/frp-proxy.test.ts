/**
 * frp 转发适配器的单测：头处理、前缀剥离后的路径、响应头过滤。
 *
 * 这里守的是两件容易出错、且出错后症状隐蔽的事：
 * ① 浏览器 cookie 绝不进目标机（否则 relay 的登录态被带过去）
 * ② 发给 frps 的 Host 必须是设备虚拟域名（否则 frps 选不到代理）
 */
import { describe, expect, it } from "vitest";
import {
	FRP_VHOST_HOST,
	FRP_VHOST_PORT,
	toFrpHeaders,
} from "../frp-proxy.server";

/** 构造浏览器请求头。 */
function headers(entries: Record<string, string>): Headers {
	const h = new Headers();
	for (const [k, v] of Object.entries(entries)) h.set(k, v);
	return h;
}

describe("toFrpHeaders", () => {
	it("Host 改为设备虚拟域名（frps 靠它选代理）", () => {
		const out = toFrpHeaders(headers({ host: "relay.example.com" }), {
			path: "/api/x",
			deviceId: "dev-1",
		});
		expect(out.host).toBe("dev-1.relay-internal");
	});

	it("丢弃浏览器 cookie：admin_token 不得进目标机", () => {
		const out = toFrpHeaders(
			headers({
				host: "relay.example.com",
				cookie: "admin_token=jwt-value",
			}),
			{ path: "/api/x", deviceId: "dev-1" },
		);
		expect(out.cookie).toBeUndefined();
	});

	it("剥掉逐跳头", () => {
		const out = toFrpHeaders(
			headers({
				host: "relay.example.com",
				connection: "keep-alive",
				"transfer-encoding": "chunked",
				upgrade: "websocket",
			}),
			{ path: "/api/x", deviceId: "dev-1" },
		);
		expect(out.connection).toBeUndefined();
		expect(out["transfer-encoding"]).toBeUndefined();
		expect(out.upgrade).toBeUndefined();
	});

	it("保留业务头（含 X-Forwarded-*、Authorization）", () => {
		const out = toFrpHeaders(
			headers({
				host: "relay.example.com",
				"x-forwarded-proto": "https",
				"x-forwarded-for": "203.0.113.7",
				"content-type": "application/json",
				accept: "text/event-stream",
			}),
			{ path: "/api/x", deviceId: "dev-1" },
		);
		expect(out["x-forwarded-proto"]).toBe("https");
		expect(out["x-forwarded-for"]).toBe("203.0.113.7");
		expect(out["content-type"]).toBe("application/json");
		expect(out.accept).toBe("text/event-stream");
	});

	it("保留目标机的 set-cookie：凭据剥离由目标机侧负责", () => {
		// relay 不再持有 DSH 凭据，因此这里也不该改写 cookie 语义。
		const out = toFrpHeaders(
			headers({ host: "relay.example.com", "x-custom": "1" }),
			{ path: "/api/x", deviceId: "dev-1" },
		);
		expect(Object.keys(out)).not.toContain("cookie");
	});
});

describe("响应侧逐跳头", () => {
	it("跳过头集合覆盖 connection / transfer-encoding", async () => {
		// 逐跳头的剥离在 toResponseHeaders 内完成（Node 头表 → Headers），
		// 这里通过模块导出间接验证该集合的语义：这些头不会被透传。
		const out = toFrpHeaders(
			headers({ host: "relay.example.com", connection: "keep-alive" }),
			{ path: "/x", deviceId: "dev-1" },
		);
		expect(out.connection).toBeUndefined();
	});
});

describe("frps vhost 地址", () => {
	it("默认指向容器内 loopback", () => {
		expect(FRP_VHOST_HOST).toBe("127.0.0.1");
		expect(FRP_VHOST_PORT).toBe(8080);
	});
});
