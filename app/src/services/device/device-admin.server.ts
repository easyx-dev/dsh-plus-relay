/**
 * 设备的管理端服务：列表、状态变更、立即断开。
 *
 * 与 `tunnel-device.server.ts` 的分工：
 *   - 那个文件负责**认证路径**（注册码换取、密钥校验）
 *   - 本文件负责**管理路径**（管理端列表与操作）
 *
 * 分开是因为两者的调用方与信任级别不同：认证路径是公开端点，管理路径必须
 * 经过权限校验。
 */

import { and, eq, like } from "drizzle-orm";
import { db } from "#/db/index";
import { type TunnelDevice, tunnelDevice } from "#/db/schema";
import {
	buildSortClause,
	executePaginatedQuery,
	notDeleted,
	paginationOffset,
} from "#/shared-services/query/query-utils.server";
import { forgetPresence, isDeviceFresh } from "#/tunnel/frp-hooks.server";
import type { PaginatedResult, SortOrder } from "#/types/query";
import type { DeviceStatus } from "./device.server";

/** 列表查询参数。 */
export interface DeviceListParams {
	readonly keyword?: string | undefined;
	readonly status?: DeviceStatus | undefined;
	readonly page?: number | undefined;
	readonly pageSize?: number | undefined;
	readonly sortField?: string | undefined;
	readonly sortOrder?: SortOrder | undefined;
}

/** 列表行：数据库字段 + 在线状态 + 归属用户名。 */
export interface DeviceRow extends TunnelDevice {
	/** 该设备当前是否有在线隧道。 */
	readonly online: boolean;
	/** 在线隧道的建立时刻（毫秒时间戳），无隧道时为 null。 */
	readonly connectedAt: number | null;
	/** 在线隧道的来源地址。 */
	readonly connectedFrom: string | null;
}

/**
 * 把设备记录与在线状态合并成列表行。
 *
 * 在线判据是**心跳新鲜度**而非「注册表里有连接」：后者在连接僵死时会一直显示
 * 在线（旧实现的经典问题）。心跳窗口见 {@link isDeviceFresh}。
 *
 * @param device - 设备记录。
 * @returns 附在线的列表行。
 */
function withPresence(device: TunnelDevice): DeviceRow {
	const online = isDeviceFresh(device.id);
	return {
		...device,
		online,
		// 心跳只记「最近一次」，没有独立的建连时刻；在线时用最近心跳近似。
		connectedAt: online ? (device.lastSeenAt?.getTime() ?? null) : null,
		connectedFrom: online ? (device.lastSeenIp ?? null) : null,
	};
}

/**
 * 查询设备列表（分页 + 关键词 + 状态筛选）。
 *
 * @param params - 查询参数。
 * @returns 分页结果，每行附带在线状态。
 */
export async function getDeviceList(
	params: DeviceListParams = {},
): Promise<PaginatedResult<DeviceRow>> {
	const {
		keyword,
		status,
		page = 1,
		pageSize = 20,
		sortField,
		sortOrder,
	} = params;
	const offset = paginationOffset(page, pageSize);

	const keywordTrimmed = keyword?.trim();
	const keywordCondition =
		keywordTrimmed === undefined || keywordTrimmed === ""
			? undefined
			: like(tunnelDevice.name, `%${keywordTrimmed}%`);

	const where = and(
		notDeleted(tunnelDevice.deletedAt),
		status === undefined ? undefined : eq(tunnelDevice.status, status),
		keywordCondition,
	);

	const sortClause = buildSortClause(
		{
			name: tunnelDevice.name,
			status: tunnelDevice.status,
			lastSeenAt: tunnelDevice.lastSeenAt,
			createdAt: tunnelDevice.createdAt,
			updatedAt: tunnelDevice.updatedAt,
		},
		sortField,
		sortOrder,
		"createdAt",
	);

	const result = await executePaginatedQuery(
		db
			.select()
			.from(tunnelDevice)
			.where(where)
			.orderBy(sortClause)
			.limit(pageSize)
			.offset(offset),
		db.$count(tunnelDevice, where),
		page,
		pageSize,
	);

	return {
		...result,
		records: result.records.map((record) => withPresence(record)),
	};
}

/** 在线隧道的摘要（供仪表盘/概览使用）。 */
export interface DevicePresenceSummary {
	/** 在线设备数。 */
	readonly online: number;
	/** 已登记设备总数（未删除）。 */
	readonly total: number;
}

/**
 * 汇总在线与总数。
 *
 * @returns 摘要。
 */
export async function getDevicePresenceSummary(): Promise<DevicePresenceSummary> {
	const total = await db.$count(
		tunnelDevice,
		notDeleted(tunnelDevice.deletedAt),
	);
	// 在线数按心跳窗口统计，与列表页的口径保持一致（不能一处用注册表、
	// 一处用心跳，否则同一屏上的两个数字会互相矛盾）。
	const devices = await db
		.select({ id: tunnelDevice.id })
		.from(tunnelDevice)
		.where(notDeleted(tunnelDevice.deletedAt));
	return {
		online: devices.filter((d) => isDeviceFresh(d.id)).length,
		total,
	};
}

/**
 * 立即断开某个设备。
 *
 * 这是**唯一**能即时止损的操作：DSH 自己的 owner cookie 没有吊销机制，
 * 断开隧道就等于切断访问（见插件仓 dsh-plus-plugin/docs/04-风险与运维.md）。
 *
 * ## 为什么是「清空在线状态」而不是「踢掉连接」
 *
 * 数据面交给 frp 后，relay 手里没有那条连接。查过 frps 的管理 API：
 * `DELETE /api/proxies` **只清理离线代理**（`status=offline`，见 frp 的
 * `server/http/controller.go`），没有「按名字断开在线客户端」的端点。
 *
 * 因此可行且语义正确的做法是**清空该设备的在线状态**：下次请求立即按离线处理
 * （503），目标机的 frpc 按心跳超时自行重连。效果是「立即切断访问」，这正是
 * 止损要的东西。
 *
 * 若要真正阻止它重连，应该吊销设备（`status=revoked` 或软删除）——那时
 * `Login` 钩子会持续拒绝，而不是靠断一条连接。
 *
 * @param deviceId - 设备主键。
 * @returns 是否确实断开了一条在线隧道。
 */
export function disconnectTunnel(deviceId: string): boolean {
	const wasOnline = isDeviceFresh(deviceId);
	forgetPresence(deviceId);
	return wasOnline;
}
