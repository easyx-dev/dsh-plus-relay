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
