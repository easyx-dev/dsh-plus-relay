/**
 * 客户端登录 Server Function。
 *
 * **不设 cookie**：返回的 JWT 由前端存进 localStorage，之后每个请求经
 * `Authorization: Bearer` 带上（见 `#/utils/client-token` 的 fetch 包装）。
 * 这样登录态不再依赖 cookie，跨端/跨域行为更可预期。
 *
 * 放在 `services/client-auth/` 而不是某个路由的 `-mods/`：`/login` 页与设备授权页
 * （`/bind`）都要用它，跟着路由走会让授权页反向依赖另一个路由目录。
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { clientLogin } from "./client-auth.server";

export const loginSchema = z.object({
	username: z.string().min(1, "用户名不能为空").max(50),
	password: z.string().min(1, "密码不能为空").max(100),
});

export const clientLoginSFn = createServerFn({ method: "POST" })
	.validator(loginSchema)
	.handler(async ({ data: { username, password } }) => {
		return await clientLogin(username, password);
	});
