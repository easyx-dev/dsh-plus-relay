/**
 * 登录页 `redirect` 参数的解析与校验。
 *
 * ## 为什么单独成模块
 *
 * 这是一个**安全边界**（开放重定向），必须能被单测直接覆盖；放在路由文件里
 * 会因为连带引入 React/antd 而难以测试。纯函数、零依赖。
 *
 * ## 威胁模型
 *
 * relay 的隧道中间件在「未登录访问 `/d/<id>/`」时会 302 到
 * `/login?redirect=<原路径>`；登录成功后前端会跳到该值。
 * 若校验过松，攻击者可以构造一条链接，让受害者登录后跳到站外（钓鱼）。
 *
 * 浏览器把开头的 `//` 视为**协议相对 URL**（`//evil.com/x` → `https://evil.com/x`），
 * 反斜杠在部分浏览器里也被规范化成斜杠。因此「以 `/` 开头」**不足以**判定站内。
 */

/** 登录后允许跳转的站内路径。 */
export interface LoginRedirect {
	/** 校验通过的站内路径；未通过时为 undefined。 */
	readonly redirect?: string;
}

/**
 * 校验 `redirect` 是否为安全的站内路径。
 *
 * 接受：`/`、`/d/<id>/`、`/admin/devices?x=1`
 * 拒绝：外部 URL、协议相对 URL（`//evil.com`）、反斜杠变体（`/\evil.com`）、
 *       非字符串、空串、不以斜杠开头的相对路径
 *
 * @param value - 来自查询串的原始值（不可信）。
 * @returns 校验结果；通过时含 `redirect`。
 */
export function parseLoginRedirect(value: unknown): LoginRedirect {
	if (typeof value !== "string" || value === "") return {};
	// 必须是以单个斜杠开头的**站内绝对路径**。
	if (!value.startsWith("/")) return {};
	// 协议相对（`//host`）与反斜杠变体（`/\host`、`\\host`）都是站外。
	if (value.startsWith("//") || value.startsWith("/\\")) return {};
	// 控制字符可能被浏览器用于绕过解析，直接拒绝。
	// 用码点判断而非正则：避免触发 noControlCharactersInRegex 这类误用告警。
	for (const ch of value) {
		const code = ch.codePointAt(0) ?? 0;
		if (code < 0x20 || code === 0x7f) return {};
	}
	return { redirect: value };
}
