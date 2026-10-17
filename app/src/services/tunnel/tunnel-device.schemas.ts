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

/** 签发注册码。 */
export const issueEnrollCodeSchema = z.object({
	/** 设备名：人工可读，注册时会被强制采用此值。 */
	expectedName: z.string().min(1, "设备名不能为空").max(100),
	/** 该设备对外的 authority，浏览器用这个域名访问。 */
	publicHost: z
		.string()
		.min(1, "公开域名不能为空")
		.max(253)
		.regex(
			// 与 DSH 的 trustedHosts 要求一致：裸 host[:port]，不含协议与路径。
			/^[a-z0-9.-]+(:\d{1,5})?$/iu,
			"公开域名必须是不含协议与路径的裸 host 或 host:port",
		),
	/** 有效期（分钟）；不传用服务端默认。 */
	ttlMinutes: z.number().int().min(1).max(1440).optional(),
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
