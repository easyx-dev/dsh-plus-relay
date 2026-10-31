/**
 * 验证码表
 */
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { createdAt, pk } from "./columns";

export const captchaCode = sqliteTable(
	"captcha_code",
	{
		...pk(),
		type: text().notNull(), // email | sms
		target: text().notNull(), // 邮箱或手机号
		code: text().notNull(),
		used: integer({ mode: "boolean" }).default(false).notNull(),
		expiredAt: integer("expired_at", { mode: "timestamp_ms" }).notNull(),
		// 验证码仅需创建时间，不套用 timestamps()
		...createdAt(),
	},
	(table) => [index("idx_captcha_target_type").on(table.target, table.type)],
);
