/**
 * 客户端设备服务：面向**已登录的客户端用户**的设备列表与解绑。
 *
 * 与 `tunnel-device.server.ts`（管理端视角，可见全部设备）分开：本模块的每个
 * 查询都以 `ownerUserId` 收窄，是客户端门户的**唯一数据入口**。
 * 这样「客户端只能看到自己的设备」这条规则只在一个地方实现，
 * 不会因为某个新端点忘了加过滤而泄漏别人的设备。
 */

import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "#/db/index";
import { tunnelDevice } from "#/db/schema";
import { logger } from "#/shared-services/logger";
import { tunnelRegistry } from "#/tunnel/registry";

/** 客户端门户里一行设备。 */
export interface ClientDeviceRow {
	readonly id: string;
	readonly name: string;
	/** active | disabled | revoked。 */
	readonly status: string;
	readonly platform: string | null;
	readonly dshVersion: string | null;
	readonly lastSeenAt: Date | null;
	/** 该设备当前是否有在线隧道（「现在能不能点进去」）。 */
	readonly online: boolean;
}

/**
 * 列出某用户名下的全部设备。
 *
 * 按「最近活跃优先」排序：客户端门户的首要用途是「打开我那台在用的机器」，
 * 把长期离线的排在后面更符合直觉。`last_seen_at` 为空（从未连过）排最后。
 *
 * @param userId - 客户端用户主键。
 * @returns 设备行（含实时在线状态）。
 */
export async function listClientDevices(
	userId: string,
): Promise<ClientDeviceRow[]> {
	const rows = await db
		.select({
			id: tunnelDevice.id,
			name: tunnelDevice.name,
			status: tunnelDevice.status,
			platform: tunnelDevice.platform,
			dshVersion: tunnelDevice.dshVersion,
			lastSeenAt: tunnelDevice.lastSeenAt,
		})
		.from(tunnelDevice)
		.where(
			and(eq(tunnelDevice.ownerUserId, userId), isNull(tunnelDevice.deletedAt)),
		)
		.orderBy(desc(tunnelDevice.lastSeenAt), desc(tunnelDevice.createdAt));

	// 在线状态来自进程内的隧道注册表，不在库里——它随连接生死，落库只会滞后。
	const registry = tunnelRegistry();
	return rows.map((row) => ({
		...row,
		online: registry.isDeviceOnline(row.id),
	}));
}

/**
 * 取一台设备的归属，用于访问鉴权。
 *
 * @param deviceId - 设备主键。
 * @returns 归属用户 id（无主设备为 null）；设备不存在或被删除时 undefined。
 */
export async function deviceOwner(
	deviceId: string,
): Promise<{ ownerUserId: string | null; status: string } | undefined> {
	const [row] = await db
		.select({
			ownerUserId: tunnelDevice.ownerUserId,
			status: tunnelDevice.status,
		})
		.from(tunnelDevice)
		.where(and(eq(tunnelDevice.id, deviceId), isNull(tunnelDevice.deletedAt)))
		.limit(1);
	return row;
}

/**
 * 客户端解绑（软删除）自己的设备。
 *
 * 只允许操作**自己名下**的设备：这条约束写在 WHERE 里，因此不能靠调用方
 * 传对参数来绕过。
 *
 * @param deviceId - 设备主键。
 * @param userId - 发起解绑的客户端用户。
 * @returns 是否确实删除了该用户名下的一台设备。
 */
export async function unbindClientDevice(
	deviceId: string,
	userId: string,
): Promise<boolean> {
	const removed = await db
		.update(tunnelDevice)
		.set({ deletedAt: new Date(), status: "revoked" })
		.where(
			and(
				eq(tunnelDevice.id, deviceId),
				eq(tunnelDevice.ownerUserId, userId),
				isNull(tunnelDevice.deletedAt),
			),
		)
		.returning({ id: tunnelDevice.id });

	if (removed.length === 0) return false;

	logger.info({ deviceId, userId }, "客户端用户解绑设备");
	return true;
}
