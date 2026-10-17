/**
 * 隧道设备表：登记被授权通过隧道接入的机器。
 *
 * 密钥只存哈希：注册时明文仅返回一次，此后 relay 无法还原。
 * 由于设备密钥等价于「把本机 DSH 暴露到公网」的授权，
 * 这里同时保留指纹与最近使用信息，供审计与吊销判断。
 */

import { sql } from "drizzle-orm";
import { index, pgTable, timestamp, uniqueIndex, varchar } from "drizzle-orm/pg-core";
import { pk, softDelete, timestamps } from "./columns";

export const tunnelDevice = pgTable(
	"tunnel_device",
	{
		...pk(),
		/** 设备名：人工可读，用于管理界面识别（不参与鉴权）。 */
		name: varchar({ length: 100 }).notNull(),
		/** 设备密钥哈希（sha256 十六进制）。 */
		keyHash: varchar("key_hash", { length: 64 }).notNull(),
		/** 密钥指纹（前 16 位），日志里标识设备而不泄露密钥。 */
		keyFingerprint: varchar("key_fingerprint", { length: 16 }).notNull(),
		/** 该设备对外的 authority，浏览器用这个域名访问（例如 dev.example）。 */
		publicHost: varchar("public_host", { length: 253 }).notNull(),
		/** 设备上报的平台信息，仅用于展示。 */
		platform: varchar({ length: 50 }),
		/** 设备上报的 DSH 版本，仅用于展示。 */
		dshVersion: varchar("dsh_version", { length: 50 }),
		/** active | disabled | revoked。只有 active 允许建立隧道。 */
		status: varchar({ length: 20 }).default("active").notNull(),
		/** 最近一次隧道建立时间。 */
		lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
		/** 最近一次隧道来源地址。 */
		lastSeenIp: varchar("last_seen_ip", { length: 64 }),
		...timestamps(),
		...softDelete(),
	},
	(table) => [
		// 一个 authority 只能属于一个设备，否则浏览器请求的归属不确定。
		// 用唯一索引而非普通索引在数据库层面兜住：服务层的占用检查存在并发窗口，
		// 两个并发注册可能同时通过检查，唯一约束会让后者失败。
		// 只约束未软删除的行，使吊销后的 authority 可以被重新分配。
		uniqueIndex("idx_tunnel_device_public_host")
			.on(table.publicHost)
			.where(sql`${table.deletedAt} is null`),
		index("idx_tunnel_device_status").on(table.status),
	],
);

export type TunnelDevice = typeof tunnelDevice.$inferSelect;
export type NewTunnelDevice = typeof tunnelDevice.$inferInsert;
