/**
 * 路径约定的单测：设备挂载解析。
 */
import { describe, expect, it } from "vitest";
import { parseDevicePath } from "../host";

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
