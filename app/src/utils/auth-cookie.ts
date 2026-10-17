/**
 * 认证 Cookie 的统一策略：`Secure`、`SameSite`、`Domain` 三处口径只在这里定义。
 *
 * ## 为什么需要显式 Domain
 *
 * relay 同时服务两个域名（见 dsh-plus/docs/06-隧道协议.md §7 ⚠️ 7）：
 *   - 管理域名（如 `relay.example.com`）—— 登录发生在这里
 *   - 隧道域名（如 `dev.example.com`）—— 浏览器实际访问 DSH 的地方
 *
 * 若 Cookie 只写在管理域名上，浏览器访问隧道域名时**不会带上它**，
 * 第 ③ 层认证就永远过不了。因此 Cookie 必须写到两者的共同父域
 * （`TUNNEL_COOKIE_DOMAIN=.example.com`）。
 *
 * ## 何时不设 Domain
 *
 * 未配置 `TUNNEL_COOKIE_DOMAIN` 时退回 host-only Cookie——这对「管理与隧道
 * 共用同一域名」的部署是正确行为（也是本地开发的情形）。此时跨域访问需要
 * 改用「隧道域名 302 到管理域名登录再跳回」的流程，本实现不覆盖。
 */

import { isCookieSecure } from "./cookie-secure";

/** 管理端认证 Cookie 的属性。 */
export interface AdminCookieOptions {
	readonly httpOnly: true;
	readonly secure: boolean;
	readonly sameSite: "lax";
	readonly path: "/";
	readonly maxAge: number;
	/** 共享父域；未配置时不带该字段（host-only）。 */
	readonly domain?: string;
}

/** 管理端 Cookie 有效期：7 天（与登录页提示一致）。 */
export const ADMIN_COOKIE_MAX_AGE_SECONDS = 7 * 24 * 3600;

/**
 * 读取共享 Cookie 域。
 *
 * @returns 形如 `.example.com` 的值，或 undefined（不设 Domain）。
 */
export function cookieDomain(): string | undefined {
	const raw = process.env.TUNNEL_COOKIE_DOMAIN?.trim();
	if (raw === undefined || raw === "") return undefined;
	// 允许写成 example.com 或 .example.com，统一带前导点。
	return raw.startsWith(".") ? raw : `.${raw}`;
}

/**
 * 计算管理端认证 Cookie 的属性。
 *
 * 写与删必须用同一套属性（尤其是 `domain` 与 `path`），否则浏览器不会
 * 覆盖/清除既有 Cookie，导致「登出后仍然登录」这类问题。
 *
 * @returns Cookie 属性。
 */
export function adminCookieOptions(): AdminCookieOptions {
	const domain = cookieDomain();
	return {
		httpOnly: true,
		secure: isCookieSecure(),
		sameSite: "lax",
		path: "/",
		maxAge: ADMIN_COOKIE_MAX_AGE_SECONDS,
		...(domain === undefined ? {} : { domain }),
	};
}
