/**
 * 设备管理的 Server Functions。
 *
 * 每个操作都挂 `adminPermGuard`：设备等价于「把一台机器的控制权暴露到公网」，
 * 因此查看与变更状态两类操作各自独立授权。
 *
 * 设备由客户端用户在自己账号下自助绑定（见 `services/device/device-bind.server.ts`），
 * 管理端不签发注册码：这里只有「看得见全部设备」与「能止损（停用/断开/吊销）」。
 *
 * 每个变更都写操作日志（`logCrud`）：relay 是唯一能记录「谁在什么时候放行了哪台
 * 机器」的地方，而这正是事后追溯的唯一依据。
 */

import { createServerFn } from "@tanstack/react-start";
import { adminPermGuard } from "#/middleware/admin-auth";
import { ADMIN_PERMISSIONS } from "#/permissions/admin-permissions";
import {
	deviceListSchema,
	disconnectDeviceSchema,
	revokeDeviceSchema,
	setDeviceStatusSchema,
} from "#/services/device/device.schemas";
import { deleteDevice, setDeviceStatus } from "#/services/device/device.server";
import {
	disconnectTunnel,
	getDeviceList,
	getDevicePresenceSummary,
} from "#/services/device/device-admin.server";
import { logCrud } from "#/shared-services/operation-log/operation-log.server";

/** 设备列表（分页 + 关键词 + 状态筛选）。 */
export const getDevicesSFn = createServerFn({ method: "GET" })
	.middleware([adminPermGuard(ADMIN_PERMISSIONS.DEVICE_VIEW)])
	.validator(deviceListSchema)
	.handler(async ({ data }) => getDeviceList(data));

/** 在线概览。 */
export const getDeviceSummarySFn = createServerFn({ method: "GET" })
	.middleware([adminPermGuard(ADMIN_PERMISSIONS.DEVICE_VIEW)])
	.handler(async () => getDevicePresenceSummary());

/** 停用或重新启用设备。 */
export const setDeviceStatusSFn = createServerFn({ method: "POST" })
	.middleware([adminPermGuard(ADMIN_PERMISSIONS.DEVICE_MANAGE)])
	.validator(setDeviceStatusSchema)
	.handler(async ({ data, context }) => {
		const device = await setDeviceStatus(data.id, data.status);
		logCrud(
			context.user,
			"device",
			data.status === "active" ? "enable" : "disable",
			{
				id: data.id,
				name: device?.name,
			},
		);
		// 停用时同时断开在线隧道：否则「停用」要等到下次重连才生效，
		// 而那可能永远不会发生。
		if (data.status === "disabled") disconnectTunnel(data.id);
		return { ok: device !== undefined };
	});

/** 吊销设备（软删除 + 状态置为 revoked）。 */
export const revokeDeviceSFn = createServerFn({ method: "POST" })
	.middleware([adminPermGuard(ADMIN_PERMISSIONS.DEVICE_MANAGE)])
	.validator(revokeDeviceSchema)
	.handler(async ({ data, context }) => {
		// 先断开再软删除：软删除只影响后续连接，在线隧道不受影响；
		// 而先断开能保证即使删除失败，访问也已经被切断。
		const disconnected = disconnectTunnel(data.id);
		const removed = await deleteDevice(data.id);
		logCrud(
			context.user,
			"device",
			"revoke",
			{ id: data.id },
			{ detail: { disconnected } },
		);
		return { ok: removed, disconnected };
	});

/** 立即断开在线隧道（设备本身保持可用，下次启动可重连）。 */
export const disconnectTunnelSFn = createServerFn({ method: "POST" })
	.middleware([adminPermGuard(ADMIN_PERMISSIONS.DEVICE_MANAGE)])
	.validator(disconnectDeviceSchema)
	.handler(async ({ data, context }) => {
		const disconnected = disconnectTunnel(data.id);
		logCrud(context.user, "device", "disconnect", { id: data.id });
		return { disconnected };
	});
