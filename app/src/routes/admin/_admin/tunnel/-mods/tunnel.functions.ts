/**
 * 隧道设备管理的 Server Functions。
 *
 * 每个操作都挂 `adminPermGuard`：隧道设备等价于「把一台机器的控制权暴露到公网」，
 * 因此查看、签发注册码、变更状态三类操作各自独立授权。
 *
 * 每个变更都写操作日志（`logCrud`）：relay 是唯一能记录「谁在什么时候放行了哪台
 * 机器」的地方，而这正是事后追溯的唯一依据。
 */

import { createServerFn } from "@tanstack/react-start";
import { adminPermGuard } from "#/middleware/admin-auth";
import { ADMIN_PERMISSIONS } from "#/permissions/admin-permissions";
import {
	disconnectTunnel,
	getTunnelDeviceList,
	getTunnelPresenceSummary,
} from "#/services/tunnel/tunnel-admin.server";
import {
	disconnectDeviceSchema,
	issueEnrollCodeSchema,
	revokeDeviceSchema,
	setDeviceStatusSchema,
	tunnelDeviceListSchema,
} from "#/services/tunnel/tunnel-device.schemas";
import {
	deleteDevice,
	issueEnrollCode,
	setDeviceStatus,
} from "#/services/tunnel/tunnel-device.server";
import { logCrud } from "#/shared-services/operation-log/operation-log.server";

/** 设备列表（分页 + 关键词 + 状态筛选）。 */
export const getTunnelDevicesSFn = createServerFn({ method: "GET" })
	.middleware([adminPermGuard(ADMIN_PERMISSIONS.TUNNEL_VIEW)])
	.validator(tunnelDeviceListSchema)
	.handler(async ({ data }) => getTunnelDeviceList(data));

/** 在线概览。 */
export const getTunnelSummarySFn = createServerFn({ method: "GET" })
	.middleware([adminPermGuard(ADMIN_PERMISSIONS.TUNNEL_VIEW)])
	.handler(async () => getTunnelPresenceSummary());

/**
 * 签发设备注册码。
 *
 * 返回值里的明文注册码**只出现这一次**——服务层只存哈希，
 * 因此界面必须提示操作者立即复制。
 */
export const issueEnrollCodeSFn = createServerFn({ method: "POST" })
	.middleware([adminPermGuard(ADMIN_PERMISSIONS.TUNNEL_ENROLL)])
	.validator(issueEnrollCodeSchema)
	.handler(async ({ data, context }) => {
		const issued = await issueEnrollCode({
			expectedName: data.expectedName,
			publicHost: data.publicHost,
			...(data.ttlMinutes === undefined ? {} : { ttlMinutes: data.ttlMinutes }),
			createdBy: context.user.id,
		});
		logCrud(context.user, "tunnel", "enroll-issue", {
			name: data.expectedName,
			id: issued.id,
		});
		return {
			code: issued.code,
			expiresAt: issued.expiresAt.toISOString(),
			publicHost: data.publicHost,
			expectedName: data.expectedName,
		};
	});

/** 停用或重新启用设备。 */
export const setTunnelDeviceStatusSFn = createServerFn({ method: "POST" })
	.middleware([adminPermGuard(ADMIN_PERMISSIONS.TUNNEL_MANAGE)])
	.validator(setDeviceStatusSchema)
	.handler(async ({ data, context }) => {
		const device = await setDeviceStatus(data.id, data.status);
		logCrud(
			context.user,
			"tunnel",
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
export const revokeTunnelDeviceSFn = createServerFn({ method: "POST" })
	.middleware([adminPermGuard(ADMIN_PERMISSIONS.TUNNEL_MANAGE)])
	.validator(revokeDeviceSchema)
	.handler(async ({ data, context }) => {
		// 先断开再软删除：软删除只影响后续连接，在线隧道不受影响；
		// 而先断开能保证即使删除失败，访问也已经被切断。
		const disconnected = disconnectTunnel(data.id);
		const removed = await deleteDevice(data.id);
		logCrud(
			context.user,
			"tunnel",
			"revoke",
			{ id: data.id },
			{ detail: { disconnected } },
		);
		return { ok: removed, disconnected };
	});

/** 立即断开在线隧道（设备本身保持可用，下次启动可重连）。 */
export const disconnectTunnelSFn = createServerFn({ method: "POST" })
	.middleware([adminPermGuard(ADMIN_PERMISSIONS.TUNNEL_MANAGE)])
	.validator(disconnectDeviceSchema)
	.handler(async ({ data, context }) => {
		const disconnected = disconnectTunnel(data.id);
		logCrud(context.user, "tunnel", "disconnect", { id: data.id });
		return { disconnected };
	});
