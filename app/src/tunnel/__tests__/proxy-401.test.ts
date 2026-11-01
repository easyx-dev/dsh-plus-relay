/**
 * 代理层测试：401 后的「换 cookie + 重试一次」语义。
 *
 * 这里只测 `proxyRequestStream` 的重试契约，不碰真实隧道——用一个最小的
 * `TunnelSession` 替身记录每次发出的请求。
 *
 * 重点覆盖三件事：
 *   1. 401 时会用**新的** cookie 重发一次
 *   2. 最多重试**一次**（重试仍 401 就把 401 回给调用方，不循环）
 *   3. 拿不到新 cookie（token 未上报）时不重试
 */
import { describe, expect, it, vi } from "vitest";
import { proxyRequestStream } from "../proxy";
import type { TunnelSession } from "../session";

/** 把字节包成一次性流（代理层现在走流式接口）。 */
function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			if (bytes.byteLength > 0) controller.enqueue(bytes);
			controller.close();
		},
	});
}

/** 造一个只实现 `stream` 的会话替身，并记录每次调用。 */
function fakeSession(
	respond: (call: number) => {
		status: number;
		headers?: Record<string, string>;
		body?: string;
	},
) {
	const calls: Array<{ path: string; headers: Record<string, string> }> = [];
	const session = {
		stream: (options: { path: string; headers: Record<string, string> }) => {
			calls.push({ path: options.path, headers: options.headers });
			const result = respond(calls.length);
			return Promise.resolve({
				status: result.status,
				headers: result.headers ?? {},
				body: streamOf(new TextEncoder().encode(result.body ?? "")),
			});
		},
	} as unknown as TunnelSession;
	return { session, calls };
}

/** 构造一个 GET 请求。 */
function getRequest(): Request {
	return new Request("http://relay.invalid/d/dev/api/x", {
		method: "GET",
		headers: { host: "relay.invalid" },
	});
}

const signal = new AbortController().signal;

describe("proxyRequestStream 的请求体策略", () => {
	/** 记录每次调用收到的 body 形态。 */
	function bodySession() {
		const calls: Array<{ body?: Uint8Array; bodyStream?: unknown }> = [];
		const session = {
			stream: (options: { body?: Uint8Array; bodyStream?: unknown }) => {
				calls.push({ body: options.body, bodyStream: options.bodyStream });
				return Promise.resolve({
					status: 200,
					headers: {},
					body: streamOf(new Uint8Array()),
				});
			},
		} as unknown as TunnelSession;
		return { session, calls };
	}

	it("小请求体整段缓冲，保留 401 重试能力", async () => {
		const { session, calls } = bodySession();
		const payload = new Uint8Array([1, 2, 3, 4]);
		const request = new Request("http://relay.invalid/d/dev/api/x", {
			method: "POST",
			headers: { host: "relay.invalid" },
			body: payload,
		});

		await proxyRequestStream(session, request, { path: "/api/x" }, signal);

		expect(calls).toHaveLength(1);
		expect(calls[0]?.bodyStream).toBeUndefined();
		expect(Array.from(calls[0]?.body ?? [])).toEqual([1, 2, 3, 4]);
	});

	it("超过缓冲上限的大请求体转成流，且不再重试", async () => {
		const { session, calls } = bodySession();
		// 2 MiB > RETRY_BODY_LIMIT(1 MiB)：走流式路径。
		const payload = new Uint8Array(2 * 1024 * 1024);
		payload[0] = 7;
		payload[payload.byteLength - 1] = 9;
		const request = new Request("http://relay.invalid/d/dev/api/upload", {
			method: "POST",
			headers: { host: "relay.invalid" },
			body: payload,
		});
		const renewCookie = vi.fn().mockResolvedValue("dsh-auth-new=fresh");

		await proxyRequestStream(
			session,
			request,
			{ path: "/api/upload" },
			signal,
			{ renewCookie },
		);

		expect(calls).toHaveLength(1);
		expect(calls[0]?.body).toBeUndefined();
		const bodyStream = calls[0]?.bodyStream as
			| ReadableStream<Uint8Array>
			| undefined;
		expect(bodyStream).toBeDefined();

		const reader = (bodyStream as ReadableStream<Uint8Array>).getReader();
		const chunks: Uint8Array[] = [];
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			if (next.value !== undefined) chunks.push(next.value);
		}
		const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
		expect(total).toBe(payload.byteLength);
		expect(chunks[0]?.[0]).toBe(7);
		expect(chunks.at(-1)?.at(-1)).toBe(9);
	});

	it("流式请求体不可重放：401 时直接回给浏览器，不再换 cookie 重发", async () => {
		const calls: unknown[] = [];
		const session = {
			stream: (options: { bodyStream?: unknown }) => {
				calls.push(options);
				return Promise.resolve({
					status: 401,
					headers: {},
					body: streamOf(new Uint8Array()),
				});
			},
		} as unknown as TunnelSession;
		const renewCookie = vi.fn().mockResolvedValue("dsh-auth-new=fresh");
		const request = new Request("http://relay.invalid/d/dev/api/upload", {
			method: "POST",
			headers: { host: "relay.invalid" },
			body: new Uint8Array(2 * 1024 * 1024),
		});

		const response = await proxyRequestStream(
			session,
			request,
			{ path: "/api/upload", dshCookie: "dsh-auth-old=stale" },
			signal,
			{ renewCookie },
		);

		expect(response.status).toBe(401);
		expect(renewCookie).not.toHaveBeenCalled();
		expect(calls).toHaveLength(1);
	});
});

describe("proxyRequestStream 的 401 重试", () => {
	it("401 后用新 cookie 重发一次并返回成功响应", async () => {
		const { session, calls } = fakeSession((call) =>
			call === 1 ? { status: 401 } : { status: 200, body: "ok" },
		);
		const renewCookie = vi.fn().mockResolvedValue("dsh-auth-new=fresh");

		const response = await proxyRequestStream(
			session,
			getRequest(),
			{ path: "/api/x", dshCookie: "dsh-auth-old=stale" },
			signal,
			{ renewCookie },
		);

		expect(response.status).toBe(200);
		expect(renewCookie).toHaveBeenCalledTimes(1);
		// 两次请求：第一次旧 cookie，第二次新 cookie。
		expect(calls).toHaveLength(2);
		expect(calls[0]?.headers.cookie).toBe("dsh-auth-old=stale");
		expect(calls[1]?.headers.cookie).toBe("dsh-auth-new=fresh");
	});

	it("重试仍 401 时只重试一次，不循环", async () => {
		const { session, calls } = fakeSession(() => ({ status: 401 }));
		const renewCookie = vi.fn().mockResolvedValue("dsh-auth-new=fresh");

		const response = await proxyRequestStream(
			session,
			getRequest(),
			{ path: "/api/x", dshCookie: "dsh-auth-old=stale" },
			signal,
			{ renewCookie },
		);

		// 关键：仍然是 401（如实回给浏览器），且只发了两次请求。
		expect(response.status).toBe(401);
		expect(calls).toHaveLength(2);
		expect(renewCookie).toHaveBeenCalledTimes(1);
	});

	it("拿不到新 cookie 时不重试", async () => {
		const { session, calls } = fakeSession(() => ({ status: 401 }));
		// token 未上报时 renewDshCookie 返回 undefined。
		const renewCookie = vi.fn().mockResolvedValue(undefined);

		const response = await proxyRequestStream(
			session,
			getRequest(),
			{ path: "/api/x", dshCookie: "dsh-auth-old=stale" },
			signal,
			{ renewCookie },
		);

		expect(response.status).toBe(401);
		expect(calls).toHaveLength(1);
	});

	it("新 cookie 与旧值相同时不重复发送", async () => {
		const { session, calls } = fakeSession(() => ({ status: 401 }));
		const renewCookie = vi.fn().mockResolvedValue("dsh-auth-old=stale");

		const response = await proxyRequestStream(
			session,
			getRequest(),
			{ path: "/api/x", dshCookie: "dsh-auth-old=stale" },
			signal,
			{ renewCookie },
		);

		expect(response.status).toBe(401);
		expect(calls).toHaveLength(1);
	});

	it("非 401 响应不触发重换", async () => {
		const { session, calls } = fakeSession(() => ({ status: 200 }));
		const renewCookie = vi.fn().mockResolvedValue("dsh-auth-new=fresh");

		const response = await proxyRequestStream(
			session,
			getRequest(),
			{ path: "/api/x", dshCookie: "dsh-auth-old=stale" },
			signal,
			{ renewCookie },
		);

		expect(response.status).toBe(200);
		expect(calls).toHaveLength(1);
		expect(renewCookie).not.toHaveBeenCalled();
	});

	it("请求体在重试时被复用（不是已被消费的流）", async () => {
		const bodies: Array<number | undefined> = [];
		const session = {
			stream: (options: { body?: Uint8Array }) => {
				bodies.push(options.body?.byteLength);
				const status = bodies.length === 1 ? 401 : 200;
				return Promise.resolve({
					status,
					headers: {},
					body: streamOf(new Uint8Array()),
				});
			},
		} as unknown as TunnelSession;

		const request = new Request("http://relay.invalid/d/dev/api/x", {
			method: "POST",
			headers: { host: "relay.invalid" },
			body: "hello-payload",
		});

		const response = await proxyRequestStream(
			session,
			request,
			{ path: "/api/x", dshCookie: "dsh-auth-old=stale" },
			signal,
			{ renewCookie: () => Promise.resolve("dsh-auth-new=fresh") },
		);

		expect(response.status).toBe(200);
		// 两次都带上了同样长度的请求体 —— 说明用的是内存副本，可安全重放。
		expect(bodies).toHaveLength(2);
		expect(bodies[0]).toBe(bodies[1]);
		expect(bodies[0]).toBeGreaterThan(0);
	});

	it("没有 renewCookie 时 401 直接返回（不重试）", async () => {
		const { session, calls } = fakeSession(() => ({ status: 401 }));

		const response = await proxyRequestStream(
			session,
			getRequest(),
			{ path: "/api/x", dshCookie: "dsh-auth-old=stale" },
			signal,
		);

		expect(response.status).toBe(401);
		expect(calls).toHaveLength(1);
	});

	it("未持有 cookie 时不会把浏览器的 cookie 透给上游", async () => {
		const { session, calls } = fakeSession(() => ({ status: 401 }));

		await proxyRequestStream(
			session,
			new Request("http://relay.invalid/d/dev/api/x", {
				method: "GET",
				headers: { host: "relay.invalid", cookie: "admin_token=relay-session" },
			}),
			{ path: "/api/x" },
			signal,
		);

		// relay 的登录 cookie 属于浏览器↔relay 那段，绝不能出现在发往 DSH 的请求里。
		expect(calls[0]?.headers.cookie).toBeUndefined();
	});
});
