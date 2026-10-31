/**
 * 代理层测试：401 后的「换 cookie + 重试一次」语义。
 *
 * 这里只测 `proxyRequest` 的重试契约，不碰真实隧道——用一个最小的
 * `TunnelSession` 替身记录每次发出的请求。
 *
 * 重点覆盖三件事：
 *   1. 401 时会用**新的** cookie 重发一次
 *   2. 最多重试**一次**（重试仍 401 就把 401 回给调用方，不循环）
 *   3. 拿不到新 cookie（token 未上报）时不重试
 */
import { describe, expect, it, vi } from "vitest";
import { proxyRequest } from "../proxy";
import type { TunnelSession } from "../session";

/** 造一个只实现 `request` 的会话替身，并记录每次调用。 */
function fakeSession(
	respond: (call: number) => {
		status: number;
		headers?: Record<string, string>;
		body?: string;
	},
) {
	const calls: Array<{ path: string; headers: Record<string, string> }> = [];
	const session = {
		request: (options: { path: string; headers: Record<string, string> }) => {
			calls.push({ path: options.path, headers: options.headers });
			const result = respond(calls.length);
			return Promise.resolve({
				status: result.status,
				headers: result.headers ?? {},
				body: new TextEncoder().encode(result.body ?? ""),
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

describe("proxyRequest 的 401 重试", () => {
	it("401 后用新 cookie 重发一次并返回成功响应", async () => {
		const { session, calls } = fakeSession((call) =>
			call === 1 ? { status: 401 } : { status: 200, body: "ok" },
		);
		const renewCookie = vi.fn().mockResolvedValue("dsh-auth-new=fresh");

		const response = await proxyRequest(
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

		const response = await proxyRequest(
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

		const response = await proxyRequest(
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

		const response = await proxyRequest(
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

		const response = await proxyRequest(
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
			request: (options: { body?: Uint8Array }) => {
				bodies.push(options.body?.byteLength);
				const status = bodies.length === 1 ? 401 : 200;
				return Promise.resolve({
					status,
					headers: {},
					body: new Uint8Array(),
				});
			},
		} as unknown as TunnelSession;

		const request = new Request("http://relay.invalid/d/dev/api/x", {
			method: "POST",
			headers: { host: "relay.invalid" },
			body: "hello-payload",
		});

		const response = await proxyRequest(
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

		const response = await proxyRequest(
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

		await proxyRequest(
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
