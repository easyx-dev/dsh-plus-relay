/**
 * 客户端门户「我的设备」Server Functions。
 *
 * 所有查询都以已登录用户为作用域（`clientAuthGuard` 提供 `userId`），
 * 因此客户端只能看到、也只能操作自己名下的设备。
 * 数据过滤本身在服务层（`tunnel-client.server.ts`）实现，这里只做包装。
 */

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { clientAuthGuard } from "#/middleware/client-auth";
import {
	listClientDevices,
	unbindClientDevice,
} from "#/services/tunnel/tunnel-client.server";

/** 列出当前用户名下的设备。 */
export const listMyDevicesSFn = createServerFn({ method: "GET" })
	.middleware([clientAuthGuard])
	.handler(async ({ context }) => {
		const devices = await listClientDevices(context.userId);
		return { devices };
	});

/** 解绑（软删除）当前用户名下的一台设备。 */
export const unbindMyDeviceSFn = createServerFn({ method: "POST" })
	.validator(z.object({ deviceId: z.string().uuid("设备 ID 不合法") }))
	.middleware([clientAuthGuard])
	.handler(async ({ data: { deviceId }, context }) => {
		const ok = await unbindClientDevice(deviceId, context.userId);
		if (!ok) {
			return { success: false as const, message: "设备不存在或不属于你" };
		}
		return { success: true as const };
	});
