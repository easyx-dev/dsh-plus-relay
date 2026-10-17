/**
 * 隧道设备的管理端服务：列表、状态变更、立即断开。
 *
 * 与 `tunnel-device.server.ts` 的分工：
 *   - 那个文件负责**认证路径**（注册码换取、密钥校验）
 *   - 本文件负责**管理路径**（管理端列表与操作）
 *
 * 分开是因为两者的调用方与信任级别不同：认证路径是公开端点，管理路径必须
 * 经过权限校验。
 */

import { and, eq, ilike, isNull, or } from "drizzle-orm";
import { db } from "#/db/index";
import { type TunnelDevice, tunnelDevice } from "#/db/schema";
import {
	buildSortClause,
	executePaginatedQuery,
	notDeleted,
	paginationOffset,
} from "#/shared-services/query/query-utils.server";
import { tunnelRegistry } from "#/tunnel/registry";
import type { PaginatedResult, SortOrder } from "#/types/query";
import type { DeviceStatus } from "./tunnel-device.server";

/** 列表查询参数。 */
export interface TunnelDeviceListParams {
	readonly keyword?: string | undefined;
	readonly status?: DeviceStatus | undefined;
	readonly page?: number | undefined;
	readonly pageSize?: number | undefined;
	readonly sortField?: string | undefined;
	readonly sortOrder?: SortOrder | undefined;
}

/** 列表行：数据库字段 + 在线状态。 */
export interface TunnelDeviceRow extends TunnelDevice {
	/** 该设备当前是否有在线隧道。 */
	readonly online: boolean;
	/** 在线隧道的建立时刻（毫秒时间戳），无隧道时为 null。 */
	readonly connectedAt: number | null;
	/** 在线隧道的来源地址。 */
	readonly connectedFrom: string | null;
}

/** 把设备记录与在线状态合并成列表行。 */
function withPresence(device: TunnelDevice): TunnelDeviceRow {
	const tunnel = tunnelRegistry().findByDevice(device.id);
	return {
		...device,
		online: tunnel !== undefined,
		connectedAt: tunnel?.connectedAt ?? null,
		connectedFrom: tunnel?.remoteAddress ?? null,
	};
}

/**
 * 查询设备列表（分页 + 关键词 + 状态筛选）。
 *
 * @param params - 查询参数。
 * @returns 分页结果，每行附带在线状态。
 */
export async function getTunnelDeviceList(
	params: TunnelDeviceListParams = {},
): Promise<PaginatedResult<TunnelDeviceRow>> {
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
	// 关键词匹配设备名或 authority：两者都是操作者用来找设备的线索。
	const keywordCondition =
		keywordTrimmed === undefined || keywordTrimmed === ""
			? undefined
			: or(
					ilike(tunnelDevice.name, `%${keywordTrimmed}%`),
					ilike(tunnelDevice.publicHost, `%${keywordTrimmed}%`),
				);

	const where = and(
		notDeleted(tunnelDevice.deletedAt),
		status === undefined ? undefined : eq(tunnelDevice.status, status),
		keywordCondition,
	);

	const sortClause = buildSortClause(
		{
			name: tunnelDevice.name,
			publicHost: tunnelDevice.publicHost,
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

	return { ...result, records: result.records.map(withPresence) };
}

/** 在线隧道的摘要（供仪表盘/概览使用）。 */
export interface TunnelPresenceSummary {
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
export async function getTunnelPresenceSummary(): Promise<TunnelPresenceSummary> {
	const total = await db.$count(
		tunnelDevice,
		notDeleted(tunnelDevice.deletedAt),
	);
	return { online: tunnelRegistry().size, total };
}

/**
 * 立即断开某个设备的在线隧道。
 *
 * 这是**唯一**能即时止损的操作：DSH 自己的 owner cookie 没有吊销机制，
 * 断开隧道就等于切断访问（见 dsh-plus/docs/04-风险与运维.md）。
 *
 * @param deviceId - 设备主键。
 * @returns 是否确实断开了一条在线隧道。
 */
export function disconnectTunnel(deviceId: string): boolean {
	return tunnelRegistry().disconnect(
		deviceId,
		"disconnected by an administrator",
	);
}

/**
 * 立即断开所有在线隧道。
 *
 * @returns 被断开的数量。
 */
export function disconnectAllTunnels(): number {
	const registry = tunnelRegistry();
	const ids = registry.list().map((tunnel) => tunnel.deviceId);
	let count = 0;
	for (const id of ids) {
		if (registry.disconnect(id, "all tunnels disconnected by an administrator"))
			count += 1;
	}
	return count;
}

/**
 * 判断某设备当前是否在线。
 *
 * @param deviceId - 设备主键。
 * @returns 在线与否。
 */
export function isDeviceOnline(deviceId: string): boolean {
	return tunnelRegistry().findByDevice(deviceId) !== undefined;
}

/** 供服务层复用的软删除查询条件。 */
export const activeDeviceCondition = and(
	isNull(tunnelDevice.deletedAt),
	eq(tunnelDevice.status, "active"),
);
