/**
 * 路径约定的单测：设备挂载解析与旧前缀跳转。
 */
import { describe, expect, it } from "vitest";
import {
	LEGACY_ADMIN_BASE,
	legacyAdminRedirect,
	parseDevicePath,
} from "../host";

const SITE = "https://relay.example";

describe("parseDevicePath", () => {
	it("识别设备根路径的两种写法", () => {
		expect(parseDevicePath("/d/abc")).toEqual({
			deviceId: "abc",
			rest: "/",
			trailingSlash: false,
		});
		expect(parseDevicePath("/d/abc/")).toEqual({
			deviceId: "abc",
			rest: "/",
			trailingSlash: true,
		});
	});

	it("保留前缀之后的路径", () => {
		expect(parseDevicePath("/d/abc/api/remote.mux")).toEqual({
			deviceId: "abc",
			rest: "/api/remote.mux",
			trailingSlash: true,
		});
	});

	it("只把第一段当设备 id", () => {
		expect(parseDevicePath("/d/a/b")?.deviceId).toBe("a");
		expect(parseDevicePath("/d/a/b")?.rest).toBe("/b");
	});

	it("拒绝非设备路径", () => {
		for (const pathname of ["/", "/d", "/d/", "/dfoo", "/devices", "/admin"]) {
			expect(parseDevicePath(pathname)).toBeUndefined();
		}
	});
});

describe("legacyAdminRedirect", () => {
	it("旧前缀本身跳到根", () => {
		expect(
			legacyAdminRedirect(new URL(LEGACY_ADMIN_BASE, SITE), "GET"),
		).toEqual({
			status: 301,
			location: "/",
		});
	});

	it("保留子路径与查询串", () => {
		expect(
			legacyAdminRedirect(
				new URL(`${LEGACY_ADMIN_BASE}/devices?tab=1`, SITE),
				"GET",
			),
		).toEqual({ status: 301, location: "/devices?tab=1" });
	});

	it("非 GET/HEAD 用 308 保留方法与请求体", () => {
		expect(
			legacyAdminRedirect(
				new URL(`${LEGACY_ADMIN_BASE}/api/tunnel/bind/start`, SITE),
				"POST",
			)?.status,
		).toBe(308);
	});

	it("不做前缀误匹配，也不碰普通路径", () => {
		expect(
			legacyAdminRedirect(new URL("/dsh_relayfoo", SITE), "GET"),
		).toBeUndefined();
		expect(
			legacyAdminRedirect(new URL("/devices", SITE), "GET"),
		).toBeUndefined();
	});
});
