/**
 * 管理端角色表
 */
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { pk, softDelete, timestamps } from "./columns";

export const adminRole = sqliteTable("admin_role", {
	...pk(),
	name: text().unique().notNull(),
	slug: text().unique().notNull(),
	permissions: text({ mode: "json" }).$type<string[]>().default([]).notNull(),
	description: text(),
	...timestamps(),
	...softDelete(),
});
