/**
 * e2e 数据库访问封装：种子数据与验证码直插
 *
 * 直接用 node:sqlite + drizzle 打开隔离库文件（与应用运行时同一驱动），
 * 种子数据一律走 drizzle 的 query builder——`id` 的默认值是 `$defaultFn`
 * 客户端生成，手写原始 SQL 时必须自己填 UUID，容易漏。
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import bcrypt from "bcryptjs";
import { sql } from "drizzle-orm";
import { drizzle, type NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";
import {
	adminRole,
	adminUser,
	captchaCode,
	clientRole,
	clientUser,
} from "#/db/schema";
import { getE2eDbUrl } from "./env";

/** e2e 根管理员邮箱：可经 E2E_ADMIN_EMAIL 覆盖，默认中性域名 */
const e2eAdminEmail = process.env.E2E_ADMIN_EMAIL ?? "root@example.com";

/** e2e 客户端用户邮箱：可经 E2E_CLIENT_EMAIL 覆盖，默认中性域名 */
const e2eClientEmail = process.env.E2E_CLIENT_EMAIL ?? "client01@example.com";

/** 根管理员测试账号（globalSetup 种子） */
export const ROOT_ADMIN = {
	username: "root",
	password: "Admin123!",
	email: e2eAdminEmail,
};

/** 客户端测试账号（globalSetup 种子） */
export const CLIENT_USER = {
	username: "client01",
	password: "Client123!",
	email: e2eClientEmail,
};

let instance: NodeSQLiteDatabase | null = null;

/** 获取 e2e 数据库实例（懒加载单例） */
export function getDb(): NodeSQLiteDatabase {
	if (!instance) {
		const path = getE2eDbUrl();
		if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
		const sqlite = new DatabaseSync(path);
		sqlite.exec("PRAGMA journal_mode = WAL");
		instance = drizzle({ client: sqlite });
	}
	return instance;
}

/** 关闭数据库连接（SQLite 无连接池，仅丢弃实例引用） */
export async function closePool(): Promise<void> {
	instance = null;
}

/**
 * 种子基础数据：预置角色 + root 管理员 + 客户端测试用户
 * 服务启动时 bootstrap 已自动迁移建表并预置配置/字典/翻译，这里只补账号与角色
 *
 * 事务内含 `bcrypt.hash` 这类异步操作，因此用手动 BEGIN/COMMIT
 * （node:sqlite 的 db.transaction 回调不能 await）。
 */
export async function seedBaseData(): Promise<void> {
	const db = getDb();
	db.run(sql.raw("BEGIN"));
	try {
		const superAdmin = db
			.insert(adminRole)
			.values({
				name: "超级管理员",
				slug: "super-admin",
				permissions: ["**"],
				description: "拥有全部权限的超级管理员角色",
			})
			.returning({ id: adminRole.id })
			.get();

		// 预置客户端角色（注册时需分配 normal-user）
		db.insert(clientRole)
			.values({
				name: "普通用户",
				slug: "normal-user",
				permissions: [],
				description: "默认注册用户的角色",
			})
			.run();
		db.insert(clientRole)
			.values({
				name: "超级用户",
				slug: "client-super-admin",
				permissions: ["**"],
				description: "拥有全部客户端权限的角色",
			})
			.run();

		// root 管理员（isRoot 唯一，绑定 super-admin 角色）
		const adminHash = await bcrypt.hash(ROOT_ADMIN.password, 10);
		db.insert(adminUser)
			.values({
				username: ROOT_ADMIN.username,
				email: ROOT_ADMIN.email,
				passwordHash: adminHash,
				adminRoleIds: [superAdmin.id],
				isRoot: true,
				status: "active",
			})
			.run();

		// 客户端测试用户（绑定 normal-user 角色）
		const clientHash = await bcrypt.hash(CLIENT_USER.password, 10);
		db.insert(clientUser)
			.values({
				username: CLIENT_USER.username,
				email: CLIENT_USER.email,
				passwordHash: clientHash,
				clientRoleIds: [],
				status: "active",
				emailVerified: true,
			})
			.run();

		db.run(sql.raw("COMMIT"));
	} catch (error) {
		db.run(sql.raw("ROLLBACK"));
		throw error;
	}
}

/**
 * 直插邮箱验证码（绕开图片验证码弹窗与 SMTP 邮件链路）
 * @param email 目标邮箱
 * @param code 6 位验证码，默认 123456
 */
export async function seedCaptcha(
	email: string,
	code = "123456",
): Promise<void> {
	getDb()
		.insert(captchaCode)
		.values({
			type: "email",
			target: email,
			code,
			used: false,
			expiredAt: new Date(Date.now() + 5 * 60 * 1000),
		})
		.run();
}

/**
 * 直插客户端测试用户（供忘记密码等需要既有账号的场景使用）
 * @returns 用户名
 */
export async function seedClientUser(
	username: string,
	email: string,
	password: string,
): Promise<string> {
	const hash = await bcrypt.hash(password, 10);
	getDb()
		.insert(clientUser)
		.values({
			username,
			email,
			passwordHash: hash,
			clientRoleIds: [],
			status: "active",
			emailVerified: true,
		})
		.run();
	return username;
}
