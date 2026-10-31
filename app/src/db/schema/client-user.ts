/**
 * 客户端用户表
 */
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { pk, softDelete, timestamps } from "./columns";

export const clientUser = sqliteTable("client_user", {
	...pk(),
	username: text().unique().notNull(),
	email: text().unique().notNull(),
	passwordHash: text("password_hash").notNull(),
	avatar: text("avatar"),
	clientRoleIds: text("client_role_ids", { mode: "json" })
		.$type<string[]>()
		.default([])
		.notNull(),
	status: text().default("active").notNull(),
	emailVerified: integer("email_verified", { mode: "boolean" })
		.default(false)
		.notNull(),
	lastLoginAt: integer("last_login_at", { mode: "timestamp_ms" }),
	...timestamps(),
	...softDelete(),
});
