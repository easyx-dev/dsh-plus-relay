/**
 * e2e 环境工具：从应用 env 文件推导隔离数据库文件路径
 *
 * SQLite 没有「建库/维护连接」的概念：隔离库就是**另一个文件**，
 * 由基础库路径加 `_e2e` 后缀得到（data/data.db → data/data_e2e.db）。
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

/** app 包目录（由本文件位置向上两级） */
export const APP_DIR = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../..",
);

/** 加载 app/.env 与 app/.env.local（.env.local 优先级更高，与 dev 行为一致） */
function loadAppEnv(): Record<string, string> {
	const merged: Record<string, string> = {};
	for (const file of [".env", ".env.local"]) {
		try {
			Object.assign(
				merged,
				dotenv.parse(readFileSync(resolve(APP_DIR, file), "utf8")),
			);
		} catch {
			// 文件不存在时跳过
		}
	}
	return merged;
}

/**
 * 推导 e2e 隔离库的文件路径
 *
 * 在扩展名前插入 `_e2e`：`data/data.db` → `data/data_e2e.db`；
 * 无扩展名时直接追加后缀。
 */
export function getE2eDbPath(): string {
	const base = loadAppEnv().DATABASE_URL || "./data/data.db";
	return base.replace(/(\.db)?$/u, "_e2e$1");
}

/**
 * 获取 e2e 数据库文件路径（可直接作为 `DATABASE_URL` 注入子进程）
 *
 * 可用 `E2E_DB_URL` 覆盖，便于在 CI 上把隔离库放到临时目录。
 */
export function getE2eDbUrl(): string {
	return process.env.E2E_DB_URL ?? getE2eDbPath();
}
