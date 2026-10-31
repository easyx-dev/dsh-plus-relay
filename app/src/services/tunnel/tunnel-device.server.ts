/**
 * 设备与设备密钥的服务层。
 *
 * 认证模型（见 dsh-plus-plugin/docs/06-隧道协议.md §4）：
 *
 *   ① 用户在自己的账号下绑定目标机（插件申请一次性设备码 → relay 网页登录并授权
 *      → 插件领取长期设备密钥），设备归属于该客户端用户
 *   ② 之后每次连接用设备密钥认证；relay 只比对哈希
 *
 * 没有「管理员签发注册码」这条旁路：设备只能由客户端账号在绑定流程中产生，
 * 归属因此总是明确的。
 *
 * 密钥用 sha256 而非 bcrypt：设备密钥是 32 字节随机值（高熵），不存在
 * 字典攻击面，而隧道握手在每次连接时都要校验，需要廉价且恒定时间的比较。
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "#/db/index";
import { type TunnelDevice, tunnelDevice } from "#/db/schema";
import { logger } from "#/shared-services/logger";

/** 设备状态。 */
export type DeviceStatus = "active" | "disabled" | "revoked";

/** 哈希一个密钥。 */
function hashSecret(secret: string): string {
	return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** 恒定时间比较两个十六进制摘要。 */
function hashEquals(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/**
 * 校验设备密钥。
 *
 * @param presentedKey - 连接时出示的密钥明文。
 * @returns 匹配且状态为 active 的设备，或 undefined。
 */
export async function verifyDeviceKey(
	presentedKey: string,
): Promise<TunnelDevice | undefined> {
	if (presentedKey === "") return undefined;
	const hash = hashSecret(presentedKey);

	// 先按哈希精确匹配：设备密钥高熵，无需遍历全部设备。
	const [device] = await db
		.select()
		.from(tunnelDevice)
		.where(and(eq(tunnelDevice.keyHash, hash), isNull(tunnelDevice.deletedAt)))
		.limit(1);

	// 双保险：即使查询命中，也做一次恒定时间比较。
	if (device === undefined || !hashEquals(device.keyHash, hash))
		return undefined;
	if (device.status !== "active") {
		logger.warn(
			{ deviceId: device.id, status: device.status },
			"隧道认证被拒：设备状态非 active",
		);
		return undefined;
	}
	return device;
}

/** 列出所有设备（含状态），按创建时间倒序。 */
export async function listDevices(): Promise<TunnelDevice[]> {
	return db
		.select()
		.from(tunnelDevice)
		.where(isNull(tunnelDevice.deletedAt))
		.orderBy(desc(tunnelDevice.createdAt));
}

/** 按主键读一个设备。 */
export async function getDevice(id: string): Promise<TunnelDevice | undefined> {
	const [device] = await db
		.select()
		.from(tunnelDevice)
		.where(and(eq(tunnelDevice.id, id), isNull(tunnelDevice.deletedAt)))
		.limit(1);
	return device;
}

/** 更新设备状态。 */
export async function setDeviceStatus(
	id: string,
	status: DeviceStatus,
): Promise<TunnelDevice | undefined> {
	const [device] = await db
		.update(tunnelDevice)
		.set({ status, updatedAt: new Date() })
		.where(and(eq(tunnelDevice.id, id), isNull(tunnelDevice.deletedAt)))
		.returning();
	return device;
}

/** 软删除一个设备（吊销并移出列表）。 */
export async function deleteDevice(id: string): Promise<boolean> {
	const [device] = await db
		.update(tunnelDevice)
		.set({ deletedAt: new Date(), status: "revoked", updatedAt: new Date() })
		.where(and(eq(tunnelDevice.id, id), isNull(tunnelDevice.deletedAt)))
		.returning({ id: tunnelDevice.id });
	return device !== undefined;
}

/** 记录一次隧道建立。 */
export async function markDeviceSeen(
	id: string,
	remoteAddress: string | undefined,
): Promise<void> {
	await db
		.update(tunnelDevice)
		.set({ lastSeenAt: new Date(), lastSeenIp: remoteAddress ?? null })
		.where(eq(tunnelDevice.id, id));
}
