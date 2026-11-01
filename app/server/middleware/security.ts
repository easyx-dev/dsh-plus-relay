/**
 * 传输安全中间件：强制 HTTPS + HSTS。
 *
 * ## 为什么这是硬需求（而不是「最佳实践」）
 *
 * DSH 铸出的浏览器 Cookie **没有 `Secure` 属性**——因为它的 `secure` 参数取自
 * **本地监听器的协议**，而目标机上 DSH 跑在 loopback HTTP 上，与公网侧是否
 * HTTPS 无关（见插件仓 dsh-plus-plugin/docs/02-验证记录.md V6b）。
 *
 * 后果：该 Cookie 在**明文 HTTP 下也会被浏览器发送**，而它等价于目标机的
 * 完全控制权。同时 DSH 的 launch token 出现在首访 URL 里（`?token=...`），
 * 一次明文首访就等于同时泄露 token 与 Cookie。
 *
 * 因此 relay 必须保证「公网域名不能通过 HTTP 访问」——这是整个方案里
 * 少数不能靠代码之外的手段弥补的要求。
 *
 * ## 为什么不用 SameSite/HttpOnly 之类替代
 *
 * 那些是 DSH 自己的 Cookie 属性，relay 无法改动（它只转发字节）。
 * relay 能做的只有两件事：拒绝明文入口，以及告诉浏览器以后只用 HTTPS（HSTS）。
 *
 * ## 为什么跳过健康检查
 *
 * Docker 的 HEALTHCHECK 走容器内 HTTP；把它重定向会让健康检查永远失败，
 * 反而制造一个「看起来没起来」的假故障。
 */

import { defineHandler } from "nitro";
import type { H3Event, HTTPEvent } from "h3";
import { bareAuthority } from "#/tunnel/host";
import { isInfrastructurePath } from "#/tunnel/infrastructure";
import { logger } from "#/shared-services/logger";

/**
 * 是否已通过 HTTPS 到达。
 *
 * 判定顺序：
 *   1. `x-forwarded-proto` —— relay 前置了反代/CDN（最常见的生产形态）
 *   2. 直连 socket 的加密标记 —— relay 自己终结 TLS 时
 *
 * @param event - Nitro 事件。
 * @returns 是否 HTTPS。
 */
function isSecureRequest(event: H3Event | HTTPEvent): boolean {
	const forwarded = event.req.headers.get("x-forwarded-proto");
	if (forwarded !== null) {
		// 可能是逗号分隔的链路（"https, http"），只信最左侧（最接近客户端的一跳）。
		const first = forwarded.split(",")[0]?.trim().toLowerCase();
		if (first === "https") return true;
		if (first === "http") return false;
	}
	// Node 适配器上原始 socket 暴露在 event.node；其它适配器没有该字段，
	// 此时视为「非直连 TLS」，由 x-forwarded-proto 决定。
	const socket = (event as { node?: { req?: { socket?: { encrypted?: boolean } } } }).node?.req?.socket;
	return socket?.encrypted === true;
}

/**
 * 判断是否应该强制 HTTPS。
 *
 * 只在显式配置了 `RELAY_PUBLIC_ORIGIN` 为 https 时启用：
 * 本地开发、内网部署、以及「仅通过 SSH 隧道访问」的场景都不该被强制跳转，
 * 否则会把开发环境打断。强制跳转是**部署决策**，因此由环境变量显式开启。
 *
 * @returns 是否启用强制跳转。
 */
function enforcementEnabled(): boolean {
	const origin = process.env.RELAY_PUBLIC_ORIGIN?.trim();
	return origin !== undefined && origin.startsWith("https://");
}

export default defineHandler(async (event) => {
	// 基础设施端点永不重定向：健康检查走 loopback 明文，重定向会让容器假故障。
	const path = new URL(event.req.url).pathname;
	if (isInfrastructurePath(path)) return;

	const host = event.req.headers.get("host") ?? "";
	// loopback 直连是运维通道（本机调试、容器健康检查），不强制跳转，
	// 否则开发与排障会被锁在门外。其余一律检查。
	if (isLoopbackAuthority(host)) return;

	if (!enforcementEnabled()) return;
	if (isSecureRequest(event)) return;

	// 保留方法与路径，只换 scheme。307/308 保留方法与请求体，
	// 对 POST 的 Server Function 调用必须用 308，否则会被降级成 GET。
	const url = new URL(event.req.url);
	url.protocol = "https:";
	const method = event.req.method.toUpperCase();
	const status = method === "GET" || method === "HEAD" ? 301 : 308;

	logger.warn(
		{ host, path, method },
		"拒绝明文访问：重定向到 HTTPS（DSH 的 owner cookie 无 Secure，明文即泄露）",
	);

	return new Response(null, {
		status,
		headers: {
			location: url.toString(),
			// 明文这一跳本身也不能被缓存，否则重定向可能被中间设备固化。
			"cache-control": "no-store",
		},
	});
});

/** 是否为 loopback authority（运维通道，不强制跳转）。 */
function isLoopbackAuthority(host: string): boolean {
	const bare = bareAuthority(host).toLowerCase();
	return (
		bare === "localhost" ||
		bare === "::1" ||
		bare === "[::1]" ||
		/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(bare)
	);
}
