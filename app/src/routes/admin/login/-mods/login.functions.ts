/**
 * 管理员登录 Server Function
 */
import { createServerFn } from "@tanstack/react-start";
import { getRequestIP, setCookie } from "@tanstack/react-start/server";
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
		// 客户端地址参与限流（账号维度由 adminLogin 自己拼）；取法与全站一致：
		// 信任 `x-forwarded-for` 最左值——它可伪造，所以真正的兜底是账号维度的退避。
		const clientIp = getRequestIP({ xForwardedFor: true }) ?? undefined;
		const result = await adminLogin(username, password, clientIp);
		if (result.success && result.token) {
			// 属性由 adminCookieOptions 统一决定；单域名下是 host-only Cookie，
			// 浏览器访问 /d/<id>/ 时自动携带（见 utils/auth-cookie.ts）。
			setCookie(COOKIE_NAMES.ADMIN_TOKEN, result.token, adminCookieOptions());
		}
		return result;
	});
