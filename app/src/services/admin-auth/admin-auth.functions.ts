/**
 * 管理端认证模块 Server Function 包装器
 * getCurrentAdminSFn / logoutSFn 被 _admin 布局、AdminAuthProvider、AdminLayout、forgot-password 多组件共享
 */
import { createServerFn } from "@tanstack/react-start";
import { deleteCookie, getCookie } from "@tanstack/react-start/server";
import { COOKIE_NAMES } from "#/constants/cookie-names";
import { adminCookieOptions } from "#/utils/auth-cookie";
import { getCurrentAdmin } from "./admin-auth.server";

/** 获取当前登录管理员信息（从请求 Cookie 解析 JWT） */
export const getCurrentAdminSFn = createServerFn({ method: "GET" }).handler(
	async () => {
		const token = getCookie(COOKIE_NAMES.ADMIN_TOKEN);
		return getCurrentAdmin(token);
	},
);

/** 退出登录：清除管理端认证 Cookie */
export const logoutSFn = createServerFn({ method: "POST" }).handler(
	async () => {
		// 删除必须与写入使用同一套属性（尤其 domain）：否则浏览器不会匹配到
		// 既有 Cookie，表现为「登出后仍然处于登录状态」。
		const { maxAge: _maxAge, ...options } = adminCookieOptions();
		deleteCookie(COOKIE_NAMES.ADMIN_TOKEN, options);
		return { success: true };
	},
);
