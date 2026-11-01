/**
 * 认证 Cookie 的统一策略：`Secure` / `SameSite` / `Path` 只在这里定义。
 *
 * relay 单域名部署：管理端与设备流量同源（`/d/<id>/`），因此 Cookie 用
 * host-only（不设 `Domain`），浏览器访问设备页时会自动带上它。
 */

import { isCookieSecure } from "./cookie-secure";

/** 管理端认证 Cookie 的属性。 */
export interface AdminCookieOptions {
	readonly httpOnly: true;
	readonly secure: boolean;
	readonly sameSite: "lax";
	readonly path: "/";
	readonly maxAge: number;
}

/** 管理端 Cookie 有效期：7 天（与登录页提示一致）。 */
export const ADMIN_COOKIE_MAX_AGE_SECONDS = 7 * 24 * 3600;

/**
 * 计算管理端认证 Cookie 的属性。
 *
 * 写与删必须用同一套属性（尤其 `path`），否则浏览器不会覆盖/清除既有 Cookie，
 * 导致「登出后仍然登录」这类问题。
 *
 * @returns Cookie 属性。
 */
export function adminCookieOptions(): AdminCookieOptions {
	return {
		httpOnly: true,
		secure: isCookieSecure(),
		sameSite: "lax",
		path: "/",
		maxAge: ADMIN_COOKIE_MAX_AGE_SECONDS,
	};
}
