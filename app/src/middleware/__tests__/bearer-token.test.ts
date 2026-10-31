/**
 * Bearer token 解析测试。
 *
 * 这是认证的入口：把 `Authorization` 头的原文翻译成 token。解析过宽会把
 * 无效值当成 token（下游校验失败，浪费一次查库），过严则会拒绝合法请求
 * （客户端用 `bearer` 小写、或值里带多余空白）。因此每个边界单列一条。
 */
import { describe, expect, it, vi } from "vitest";

// 该模块 import 了 TanStack Start 的请求上下文 helper；本测试只覆盖纯函数，
// 桩掉它们以免在无请求上下文的测试环境里报错。
vi.mock("@tanstack/react-start/server", () => ({
	getCookie: vi.fn(() => undefined),
	getRequestHeader: vi.fn(() => undefined),
}));

import { parseBearerToken } from "#/middleware/client-auth.server";

describe("parseBearerToken", () => {
	it("解析标准的 Bearer 头", () => {
		expect(parseBearerToken("Bearer abc123")).toBe("abc123");
	});

	it("大小写不敏感（HTTP 语义）", () => {
		expect(parseBearerToken("bearer abc123")).toBe("abc123");
		expect(parseBearerToken("BEARER abc123")).toBe("abc123");
		expect(parseBearerToken("BeArEr abc123")).toBe("abc123");
	});

	it("容忍 scheme 与 token 间的多余空白及首尾空白", () => {
		expect(parseBearerToken("  Bearer   abc123  ")).toBe("abc123");
		expect(parseBearerToken("Bearer\tabc123")).toBe("abc123");
	});

	it("token 内的字符原样保留（JWT 含点号与连字符）", () => {
		const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig-part_2";
		expect(parseBearerToken(`Bearer ${jwt}`)).toBe(jwt);
	});

	it("头缺失或为空时返回 undefined", () => {
		expect(parseBearerToken(undefined)).toBeUndefined();
		expect(parseBearerToken(null)).toBeUndefined();
		expect(parseBearerToken("")).toBeUndefined();
		expect(parseBearerToken("   ")).toBeUndefined();
	});

	it("只有 scheme 而无 token 时返回 undefined", () => {
		expect(parseBearerToken("Bearer")).toBeUndefined();
		expect(parseBearerToken("Bearer ")).toBeUndefined();
		expect(parseBearerToken("Bearer   ")).toBeUndefined();
	});

	it("拒绝其它 scheme（不把它当作 Bearer）", () => {
		expect(parseBearerToken("Basic dXNlcjpwYXNz")).toBeUndefined();
		expect(parseBearerToken("Token abc123")).toBeUndefined();
	});

	it("拒绝没有 scheme 的裸 token", () => {
		// 裸值不是合法 Authorization 头；放行会让「空 scheme」也变成通过路径。
		expect(parseBearerToken("abc123")).toBeUndefined();
	});
});
