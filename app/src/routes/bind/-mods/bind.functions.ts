/**
 * 设备绑定的客户端侧 Server Functions。
 *
 * 面向**已登录的客户端用户**：查看待授权的设备码、批准它。
 * 批准后设备归该用户所有，可在「我的设备」里看到并访问。
 *
 * 这里的两个 SFn 都挂 `clientAuthGuard`，因此 `userId` 来自已验证的登录态，
 * 不接受调用方传入——设备归属因此无法被伪造。
 */

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { clientAuthGuard } from "#/middleware/client-auth";
import { approveBind, inspectBind } from "#/services/tunnel/tunnel-bind.server";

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
 * 必须已登录：设备归属需要一个确定的责任主体。
 */
export const approveBindSFn = createServerFn({ method: "POST" })
	.validator(bindCodeSchema)
	.middleware([clientAuthGuard])
	.handler(async ({ data: { code }, context }) => {
		const ok = await approveBind(code, context.userId);
		if (!ok) {
			return {
				success: false as const,
				message: "设备码无效、已过期或已被使用",
			};
		}
		return { success: true as const };
	});
