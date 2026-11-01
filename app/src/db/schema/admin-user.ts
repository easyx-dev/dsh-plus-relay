/**
 * 管理员用户表
 */

import { sql } from "drizzle-orm";
import {
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { pk, softDelete, timestamps } from "./columns";

export const adminUser = sqliteTable(
	"admin_user",
	{
		...pk(),
		username: text().unique().notNull(),
		email: text().unique().notNull(),
		passwordHash: text("password_hash").notNull(),
		avatar: text("avatar"),
		adminRoleIds: text("admin_role_ids", { mode: "json" })
			.$type<string[]>()
			.default([])
			.notNull(),
		isRoot: integer("is_root", { mode: "boolean" }).default(false).notNull(),
		status: text().default("active").notNull(),
		/**
		 * 令牌版本：每次改密/重置密码自增。
		 *
		 * JWT 是无状态的，7 天内无法逐个作废；把它写进载荷，鉴权时与这里的值比对，
		 * 「重置密码」才真正等于「踢掉所有已签发的会话」。
		 */
		tokenVersion: integer("token_version").default(0).notNull(),
		lastLoginAt: integer("last_login_at", { mode: "timestamp_ms" }),
		...timestamps(),
		...softDelete(),
	},
	(table) => [
		// 数据库层面保证只有一个 root 用户
		uniqueIndex("idx_admin_user_single_root")
			.on(table.isRoot)
			.where(sql`${table.isRoot} = true`),
	],
);
