/**
 * 登录 `redirect` 校验测试。
 *
 * 这是安全边界（开放重定向），因此对每一种「看起来像站内」的绕过形式都单列一条。
 */
import { describe, expect, it } from "vitest";
import { parseLoginRedirect } from "../login-redirect";

describe("parseLoginRedirect", () => {
	it("接受站内绝对路径", () => {
		expect(parseLoginRedirect("/")).toEqual({ redirect: "/" });
		expect(parseLoginRedirect("/d/abc/")).toEqual({ redirect: "/d/abc/" });
		expect(parseLoginRedirect("/admin/devices")).toEqual({
			redirect: "/admin/devices",
		});
		expect(parseLoginRedirect("/admin/devices?page=2")).toEqual({
			redirect: "/admin/devices?page=2",
		});
	});

	it("拒绝外部 URL", () => {
		expect(parseLoginRedirect("https://evil.com/")).toEqual({});
		expect(parseLoginRedirect("http://evil.com")).toEqual({});
		expect(parseLoginRedirect("javascript:alert(1)")).toEqual({});
	});

	it("拒绝协议相对 URL（//host）", () => {
		// 浏览器会把它解析成 https://evil.com/ —— 只判 startsWith('/') 会漏掉。
		expect(parseLoginRedirect("//evil.com")).toEqual({});
		expect(parseLoginRedirect("//evil.com/path")).toEqual({});
	});

	it("拒绝反斜杠变体（部分浏览器把 \\ 规范化为 /）", () => {
		expect(parseLoginRedirect("/\\evil.com")).toEqual({});
		expect(parseLoginRedirect("/\\\\evil.com")).toEqual({});
	});

	it("拒绝相对路径（不以斜杠开头）", () => {
		expect(parseLoginRedirect("admin/tunnel")).toEqual({});
		expect(parseLoginRedirect("../admin")).toEqual({});
	});

	it("拒绝非字符串与空值", () => {
		expect(parseLoginRedirect(undefined)).toEqual({});
		expect(parseLoginRedirect(null)).toEqual({});
		expect(parseLoginRedirect(42)).toEqual({});
		expect(parseLoginRedirect({})).toEqual({});
		expect(parseLoginRedirect([])).toEqual({});
		expect(parseLoginRedirect("")).toEqual({});
	});

	it("拒绝含控制字符的值（解析绕过）", () => {
		expect(parseLoginRedirect("/\n/evil.com")).toEqual({});
		expect(parseLoginRedirect("/\u0000evil")).toEqual({});
	});
});
