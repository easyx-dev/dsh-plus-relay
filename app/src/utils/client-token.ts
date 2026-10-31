/**
 * 客户端登录态：token 存放与请求注入。
 *
 * ## 为什么不用 cookie
 *
 * 登录态走 `Authorization: Bearer <jwt>`，token 存在浏览器本地。
 * 这样登录机制不依赖 cookie，行为在跨端、跨域与无 cookie 环境下都可预期。
 *
 * **例外**：`/d/<id>/` 那一跳要加载 DSH 自己的页面、静态资源与 mux WebSocket，
 * 浏览器对这三类请求**在物理上无法附加自定义 header**（`<script>` 没有 headers
 * 概念，`WebSocket` 构造函数也没有该参数）。所以那一跳由 relay 用**一次性 URL
 * 票据**换一份窄作用域的传输凭据（cookie 形态）来承载 ——
 * 它承载的是「隧道传输凭据」，不是用户的登录态。见 relay 侧
 * `app/src/tunnel/device-ticket.server.ts` 的模块注释。
 */

/** 本地存储的 key。改名即让所有已登录用户重新登录，因此保持稳定。 */
export const CLIENT_TOKEN_KEY = "dsh_relay_client_token";

/** 读取 token；SSR 或未登录时返回 null。 */
export function readClientToken(): string | null {
	if (typeof localStorage === "undefined") return null;
	return localStorage.getItem(CLIENT_TOKEN_KEY);
}

/** 保存 token。 */
export function writeClientToken(token: string): void {
	if (typeof localStorage === "undefined") return;
	localStorage.setItem(CLIENT_TOKEN_KEY, token);
}

/** 清除 token（退出登录）。 */
export function clearClientToken(): void {
	if (typeof localStorage === "undefined") return;
	localStorage.removeItem(CLIENT_TOKEN_KEY);
}

/** 标记 fetch 已被包装，避免重复包装导致每层都注入一次头。 */
const INSTALL_FLAG = "__dshRelayAuthFetchInstalled";

/**
 * 给本站请求自动带上 `Authorization: Bearer <token>`。
 *
 * ## 为什么包 `fetch` 而不是逐个 SFn 加头
 *
 * TanStack Start 的 Server Function 调用由框架内部发起，调用方无法逐次传
 * 自定义 header。而本项目有多个页面（设备列表、绑定授权、插件面板）都要认证，
 * 逐个改造既重复又容易漏 —— 漏掉的那次会静默变成 401，排查成本高。
 *
 * 包在最外层则「只要带了 token 就一定被注入」，与会话相关的行为集中在一处。
 *
 * ## 行为约定
 *
 * - **只在浏览器**执行；SSR 直接返回。
 * - **只对同源请求**注入：跨域请求带上本站 token 会把它泄露给第三方。
 * - **不覆盖**调用方已显式设置的 `Authorization`（例如将来接其它 API）。
 * - **幂等**：重复调用只包装一次。
 *
 * @param target - 承载 fetch 的对象，默认 `globalThis`（便于测试注入）。
 */
export function installClientAuthFetch(
	target: typeof globalThis = globalThis,
): void {
	const holder = target as unknown as Record<string, unknown>;
	if (holder[INSTALL_FLAG] === true) return;
	if (typeof target.fetch !== "function") return;

	const original = target.fetch.bind(target);
	holder[INSTALL_FLAG] = true;

	holder.fetch = (
		input: RequestInfo | URL,
		init?: RequestInit,
	): Promise<Response> => {
		const token = readClientToken();
		if (token === null) return original(input, init);

		// 判断是否同源：只有同源请求才配得上本站 token。
		const url =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url;
		if (!isSameOrigin(url)) return original(input, init);

		const headers = new Headers(
			init?.headers ?? (input instanceof Request ? input.headers : undefined),
		);
		// 调用方显式提供的优先：我们只是补默认值。
		if (!headers.has("authorization"))
			headers.set("authorization", `Bearer ${token}`);

		return original(input, { ...init, headers });
	};
}

/**
 * 判断 URL 是否与当前页面同源。
 *
 * 相对路径（`/api/...`）一律视为同源；绝对 URL 则比较 origin。
 *
 * @param url - 请求 URL，可能是相对路径或绝对 URL。
 * @returns 是否同源。
 */
function isSameOrigin(url: string): boolean {
	if (typeof location === "undefined") return false;
	// 相对路径：TanStack Start 的 SFn 调用都是这种形态。
	if (!/^[a-z][a-z0-9+.-]*:/iu.test(url)) return true;
	try {
		return new URL(url).origin === location.origin;
	} catch {
		// 无法解析的 URL 不当同源处理，宁可少注入一次头。
		return false;
	}
}
