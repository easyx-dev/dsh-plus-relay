/**
 * 插件端点 JSON 响应的单测：状态码与缓存/内容类型头。
 */
import { describe, expect, it } from "vitest";
import { apiJson } from "../api-json";

describe("apiJson", () => {
	it("默认 200，并带统一的 JSON 与 no-store 头", async () => {
		const response = apiJson({ ok: true });
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe(
			"application/json; charset=utf-8",
		);
		expect(response.headers.get("cache-control")).toBe("no-store");
		await expect(response.json()).resolves.toEqual({ ok: true });
	});

	it("可指定错误状态码", () => {
		const response = apiJson({ error: "invalid_body" }, 400);
		expect(response.status).toBe(400);
	});
});
