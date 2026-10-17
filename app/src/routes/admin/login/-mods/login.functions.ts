/**
 * 管理员登录 Server Function
 */
import { createServerFn } from "@tanstack/react-start";
import { setCookie } from "@tanstack/react-start/server";
import { z } from "zod";
import { COOKIE_NAMES } from "#/constants/cookie-names";
import { adminLogin } from "#/services/admin-auth/admin-auth.server";
import { adminCookieOptions } from "#/utils/auth-cookie";

export const loginSchema = z.object({
	username: z.string().min(1, "用户名不能为空").max(50),
	password: z.string().min(1, "密码不能为空").max(100),
});

export const adminLoginSFn = createServerFn({ method: "POST" })
	.validator(loginSchema)
	.handler(async ({ data: { username, password } }) => {
		const result = await adminLogin(username, password);
		if (result.success && result.token) {
			// 属性由 adminCookieOptions 统一决定：隧道域名也要能读到这个 Cookie，
			// 否则浏览器访问隧道时会缺认证（见 utils/auth-cookie.ts）。
			setCookie(COOKIE_NAMES.ADMIN_TOKEN, result.token, adminCookieOptions());
		}
		return result;
	});
