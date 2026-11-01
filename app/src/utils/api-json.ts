/**
 * 插件端点共用的 JSON 响应：统一 content-type 与 `no-store`。
 *
 * 这些端点的调用方是目标机上的插件，响应不允许被任何缓存复用。
 */
/**
 * @param value - 响应体（JSON 序列化）。
 * @param status - HTTP 状态码。
 * @param extraHeaders - 追加的响应头（如 429 的 `retry-after`）。
 * @returns 响应对象。
 */
export function apiJson(
	value: unknown,
	status = 200,
	extraHeaders: Record<string, string> = {},
): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: {
			"content-type": "application/json; charset=utf-8",
			"cache-control": "no-store",
			...extraHeaders,
		},
	});
}
