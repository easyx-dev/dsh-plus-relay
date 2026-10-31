/**
 * 隧道访问票据 Server Function：把「已登录的 header 会话」换成一张
 * 通往某台设备的一次性 URL 票据。
 *
 * 客户端门户点「访问」时调用它；随后浏览器跳转 `/d/<id>/?t=<票据>`，
 * 由 Nitro 中间件兑换成绑定该设备的传输凭据（见 `#/tunnel/device-ticket.server`
 * 的模块注释，那里解释了为什么这一跳无法用 header）。
 *
 * ## 归属校验在这里
 *
 * 只有「设备归属于当前登录用户」才签发票据。管理员不受此限（超管可访问全部设备），
 * 但管理员走的是管理端 cookie，不经过本 SFn。
 */

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { clientAuthGuard } from "#/middleware/client-auth";
import { deviceOwner } from "#/services/tunnel/tunnel-client.server";
import { issueDeviceTicket } from "#/tunnel/device-ticket.server";

/** 签发票据的结果。 */
export interface DeviceTicketResult {
	readonly success: boolean;
	/** 可直接 `location.assign` 的相对路径；失败时无。 */
	readonly url?: string;
	readonly message?: string;
}

export const issueDeviceTicketSFn = createServerFn({ method: "POST" })
	.validator(z.object({ deviceId: z.string().uuid("设备 ID 不合法") }))
	.middleware([clientAuthGuard])
	.handler(
		async ({ data: { deviceId }, context }): Promise<DeviceTicketResult> => {
			const owner = await deviceOwner(deviceId);
			if (owner === undefined) {
				return { success: false, message: "设备不存在" };
			}
			if (owner.ownerUserId !== context.userId) {
				// 不区分「不存在」与「不属于你」，避免用它探测设备是否存在。
				return { success: false, message: "设备不存在或不属于你" };
			}
			if (owner.status !== "active") {
				return { success: false, message: "设备已停用，请联系管理员" };
			}

			const ticket = issueDeviceTicket(deviceId, context.userId);
			return {
				success: true,
				url: `/d/${deviceId}/?t=${encodeURIComponent(ticket)}`,
			};
		},
	);
