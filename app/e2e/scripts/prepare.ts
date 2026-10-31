/**
 * e2e 前置脚本：重置隔离数据库文件 → 迁移建表 → 种子账号（幂等）
 * 在 webServer 启动前执行，随后服务启动时 bootstrap 自动补齐预置配置/字典/翻译
 */

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/node-sqlite";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { closePool, seedBaseData } from "../helpers/db";
import { APP_DIR, getE2eDbUrl } from "../helpers/env";

/** 删除隔离库文件（含 WAL 伴生文件），得到全新数据库 */
export function resetE2eDb(): void {
	const path = getE2eDbUrl();
	if (path === ":memory:") return;
	for (const suffix of ["", "-wal", "-shm"]) {
		const file = `${path}${suffix}`;
		if (existsSync(file)) rmSync(file, { force: true });
	}
	console.log(`[e2e] 已删除隔离库 ${path}`);
}

/**
 * 用 drizzle 的迁移器建表
 *
 * 与生产 bootstrap 的 runMigrations 走同一条路径（__drizzle_migrations 记录哈希），
 * 因此应用启动时不会重跑迁移。
 */
export function migrateE2eDb(): void {
	const folder = join(APP_DIR, "drizzle");
	if (!existsSync(folder)) {
		throw new Error(`迁移目录不存在，无法准备 e2e 数据库：${folder}`);
	}
	const path = getE2eDbUrl();
	// node:sqlite 不自动创建父目录
	if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
	const sqlite = new DatabaseSync(path);
	sqlite.exec("PRAGMA journal_mode = WAL");
	migrate(drizzle({ client: sqlite }), {
		migrationsFolder: folder,
		migrationsTable: "__drizzle_migrations",
	});
	console.log("[e2e] 迁移已应用");
}

/** 完整数据准备流程 */
export async function prepareE2eData(): Promise<void> {
	resetE2eDb();
	migrateE2eDb();
	await seedBaseData();
}

// 直接以脚本方式运行时执行（被其他模块 import 时不触发）
if (import.meta.url === new URL(process.argv[1], "file:").href) {
	prepareE2eData()
		.then(() => closePool())
		.then(() => process.exit(0))
		.catch((err: unknown) => {
			console.error("[e2e] 数据准备失败:", err);
			process.exit(1);
		});
}
