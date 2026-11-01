/**
 * 设备绑定的 Server Functions。
 *
 * 面向**已登录的管理员**：查看待授权的设备码、批准它。
 * 单人部署下管理端账号就是设备归属人，批准后可在管理端设备列表里访问。
 *
 * 批准 SFn 挂 `adminAuthGuard`，因此操作者身份来自已验证的登录态，
 * 不接受调用方传入——设备归属因此无法被伪造。
 */

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { adminAuthGuard } from "#/middleware/admin-auth";
import { approveBind, inspectBind } from "#/services/device/device-bind.server";

/** 设备码入参。 */
export const bindCodeSchema = z.object({
	code: z.string().min(1, "设备码不能为空").max(64),
});

/**
 * 查看设备码对应的设备信息，供授权页展示「是哪台机器」。
 *
 * 不要求登录：用户可能在未登录时先打开授权链接，看到设备名后再去登录。
 * 这里**只**返回发起方自己上报的展示信息（设备名/平台/版本），
 * 不含任何用户数据，因此未登录可见不构成信息泄漏。
 */
export const inspectBindSFn = createServerFn({ method: "GET" })
	.validator(bindCodeSchema)
	.handler(async ({ data: { code } }) => {
		const status = await inspectBind(code);
		if (status === undefined) {
			return { found: false as const };
		}
		return {
			found: true as const,
			requestedName: status.requestedName,
			platform: status.platform,
			dshVersion: status.dshVersion,
			approved: status.approved,
			expiresAt: status.expiresAt.toISOString(),
		};
	});

/**
 * 批准设备绑定（把该设备码归到自己名下）。
 *
 * 必须已登录：设备归属需要一个确定的责任主体（管理端账号）。
 */
export const approveBindSFn = createServerFn({ method: "POST" })
	.validator(bindCodeSchema)
	.middleware([adminAuthGuard])
	.handler(async ({ data: { code }, context }) => {
		const ok = await approveBind(code, context.user.id);
		if (!ok) {
			return {
				success: false as const,
				message: "设备码无效、已过期或已被使用",
			};
		}
		return { success: true as const };
	});
