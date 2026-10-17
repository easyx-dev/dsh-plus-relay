/**
 * 设备注册码表：一次性、短时有效的插件接入凭据。
 *
 * 用途：操作者在管理界面生成一个注册码，写到目标机的插件配置里；插件启动时
 * 用它换取长期设备密钥，随后注册码即作废。
 *
 * 为什么不用管理员账密：管理员密码写进目标机的 patch 文件意味着长期明文凭据
 * 落在磁盘上；注册码一次性且短时有效，即使泄漏窗口也极小
 * （见 dsh-plus/docs/06-隧道协议.md §5）。
 */

import { index, pgTable, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { pk, timestamps } from "./columns";

export const tunnelEnrollCode = pgTable(
	"tunnel_enroll_code",
	{
		...pk(),
		/** 注册码哈希（sha256 十六进制）：明文只在生成时显示一次。 */
		codeHash: varchar("code_hash", { length: 64 }).notNull(),
		/** 该注册码预绑定的设备名；注册时必须一致，避免注册码被挪作他用。 */
		expectedName: varchar("expected_name", { length: 100 }).notNull(),
		/** 该注册码预绑定的 authority；注册后设备的 publicHost 即此值。 */
		publicHost: varchar("public_host", { length: 253 }).notNull(),
		/** 过期时刻。 */
		expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
		/** 被消费的时刻；非空即已使用。 */
		usedAt: timestamp("used_at", { withTimezone: true }),
		/** 消费它的设备。 */
		usedByDeviceId: uuid("used_by_device_id"),
		/** 生成者（管理员 id）。 */
		createdBy: uuid("created_by"),
		...timestamps(),
	},
	(table) => [
		index("idx_tunnel_enroll_code_hash").on(table.codeHash),
		index("idx_tunnel_enroll_code_expires").on(table.expiresAt),
	],
);

export type TunnelEnrollCode = typeof tunnelEnrollCode.$inferSelect;
