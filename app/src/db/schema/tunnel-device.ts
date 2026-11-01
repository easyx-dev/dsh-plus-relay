/**
 * 设备表：登记被授权通过隧道接入的机器。
 *
 * 密钥只存哈希：注册时明文仅返回一次，此后 relay 无法还原。
 * 由于设备密钥等价于「把本机 DSH 暴露到公网」的授权，
 * 这里同时保留指纹与最近使用信息，供审计与吊销判断。
 */

import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { pk, softDelete, timestamps } from "./columns";

export const tunnelDevice = sqliteTable(
	"tunnel_device",
	{
		...pk(),
		/** 设备名：人工可读，用于管理界面识别（不参与鉴权）。 */
		name: text().notNull(),
		/** 设备密钥哈希（sha256 十六进制）。 */
		keyHash: text("key_hash").notNull(),
		/** 密钥指纹（前 16 位），日志里标识设备而不泄露密钥。 */
		keyFingerprint: text("key_fingerprint").notNull(),
		/** 设备上报的平台信息，仅用于展示。 */
		platform: text("platform"),
		/** 设备上报的 DSH 版本，仅用于展示。 */
		dshVersion: text("dsh_version"),
		/** active | disabled | revoked。只有 active 允许建立隧道。 */
		status: text().default("active").notNull(),
		/** 最近一次隧道建立时间。 */
		lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
		/** 最近一次隧道来源地址。 */
		lastSeenIp: text("last_seen_ip"),
		...timestamps(),
		...softDelete(),
	},
	(table) => [
		// 设备以主键（UUID）唯一标识，对外经 `/d/<id>/` 访问，因此不再需要
		// authority 唯一约束——早期「每设备一个域名」的模型已废弃。
		index("idx_tunnel_device_status").on(table.status),
	],
);

export type TunnelDevice = typeof tunnelDevice.$inferSelect;
export type NewTunnelDevice = typeof tunnelDevice.$inferInsert;
