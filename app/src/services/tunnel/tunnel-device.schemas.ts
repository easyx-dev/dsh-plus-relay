/**
 * 隧道设备管理的 Zod Schema。
 *
 * 列表查询以 `listSchema` 为基座扩展，保证分页/排序参数与其它管理页一致。
 */

import { z } from "zod";
import { idSchema, listSchema } from "#/validators/common.schemas";

/** 设备状态枚举（与服务层 DeviceStatus 对应）。 */
export const deviceStatusSchema = z.enum(["active", "disabled", "revoked"]);

/**
 * 设备列表查询。
 *
 * `status` 用于按状态筛选；空字符串视为「全部」，避免前端清空筛选时传空串被拒。
 */
export const tunnelDeviceListSchema = listSchema.extend({
	status: deviceStatusSchema.optional(),
});

/** 停用/启用设备。 */
export const setDeviceStatusSchema = z.object({
	id: z.string().min(1),
	status: z.enum(["active", "disabled"]),
});

/** 吊销设备（软删除）。 */
export const revokeDeviceSchema = idSchema;

/** 立即断开在线隧道。 */
export const disconnectDeviceSchema = idSchema;
