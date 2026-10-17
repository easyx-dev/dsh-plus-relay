/**
 * 安全响应头插件：给所有 HTTPS 响应加 HSTS。
 *
 * ## 为什么需要它（而不只是中间件的重定向）
 *
 * 中间件能拒绝**明文到达**的请求，但拦不住「浏览器第一次就用 HTTP 访问」——
 * 在浏览器收到过 HSTS 之前，它不会主动升级 scheme。攻击者只需让受害者发出
 * 一次 `http://dev.example.com/...` 就能同时拿到 launch token 与 owner cookie
 * （DSH 的 Cookie 没有 `Secure`，见 docs/02 V6b）。
 *
 * 因此必须让浏览器**记住**以后只用 HTTPS：`Strict-Transport-Security`。
 *
 * ## 只在 HTTPS 响应上发送
 *
 * 规范要求 HSTS 头只在安全连接上被采纳；发在明文响应上会被忽略（且可能被
 * 中间人剥离）。这里只在 `isSecure` 时附加，避免给出「已经保护了」的错觉。
 *
 * ## includeSubDomains 的取舍
 *
 * 默认**不加**：relay 可能与其它服务共用父域，加上会把 HSTS 强加给同域下
 * 所有子域（包括那些可能只有 HTTP 的）。需要时由 `HSTS_INCLUDE_SUBDOMAINS=true`
 * 显式开启。
 *
 * ## preload 的取舍
 *
 * 默认**不加**：提交 preload 列表是不可逆的（浏览器内置后难以撤回），
 * 且要求 includeSubDomains。由 `HSTS_PRELOAD=true` 显式开启。
 */

import { definePlugin } from "nitro";
import type { HTTPEvent } from "h3";
import { logger } from "#/shared-services/logger";

/** HSTS 有效期：180 天。 */
const HSTS_MAX_AGE_SECONDS = 15_552_000;

/** 是否判定为安全响应（据此决定是否发 HSTS）。 */
function isSecure(event: HTTPEvent): boolean {
	const forwarded = event.req.headers.get("x-forwarded-proto");
	if (forwarded !== null) {
		const first = forwarded.split(",")[0]?.trim().toLowerCase();
		if (first === "https") return true;
		if (first === "http") return false;
	}
	const socket = (event as { node?: { req?: { socket?: { encrypted?: boolean } } } }).node?.req?.socket;
	return socket?.encrypted === true;
}

/** 组装 HSTS 值。 */
function hstsValue(): string {
	const parts = [`max-age=${String(HSTS_MAX_AGE_SECONDS)}`];
	if (process.env.HSTS_INCLUDE_SUBDOMAINS === "true") parts.push("includeSubDomains");
	if (process.env.HSTS_PRELOAD === "true") parts.push("preload");
	return parts.join("; ");
}

export default definePlugin((nitroApp) => {
	nitroApp.hooks.hook("response", (res, event) => {
		if (!isSecure(event)) return;
		// 头已存在时（例如上游反代已设置）不覆盖：上游更了解自己的域名范围。
		if (res.headers.has("strict-transport-security")) return;
		try {
			res.headers.set("strict-transport-security", hstsValue());
			// 禁止浏览器用嗅探改变 Content-Type：relay 会转发 DSH 的响应，
			// 而 DSH 的部分端点（如下载）依赖正确的类型判定。
			if (!res.headers.has("x-content-type-options")) {
				res.headers.set("x-content-type-options", "nosniff");
			}
		} catch {
			// 不可变响应头（某些运行时对某些响应加锁）不应让请求失败。
		}
	});

	logger.info(
		{ hsts: hstsValue(), includeSubDomains: process.env.HSTS_INCLUDE_SUBDOMAINS === "true" },
		"安全响应头插件已装载（HSTS 仅作用于 HTTPS 响应）",
	);
});
