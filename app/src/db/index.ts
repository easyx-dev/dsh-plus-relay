/**
 * 数据库客户端：基于 node:sqlite（Node 内置驱动）+ drizzle
 *
 * 单文件嵌入式库，没有连接池与独立服务进程：relay 是单实例部署，
 * 数据量与并发都很低，一个文件即可覆盖，部署也少一个容器。
 * withTransaction 是统一的事务助手（回调必须同步，见该函数说明）。
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { drizzle, type NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";

/** 数据库实例类型（无 schema 模式，查询一律使用 query builder） */
export type Db = NodeSQLiteDatabase;

/** 从 db.transaction 回调参数推导事务实例类型，规避与内部 SQLiteAsyncTransaction 的类型偏差 */
type TxOf<D> = D extends {
	transaction: (fn: (tx: infer T) => unknown, ...args: never[]) => unknown;
}
	? T
	: never;

/** 事务实例类型（无 relations，查询一律使用 query builder） */
export type Tx = TxOf<Db>;

/** 读取数据库文件路径（未配置时落在 app/data/data.db） */
function getDbPath(): string {
	return process.env.DATABASE_URL || "./data/data.db";
}

function createDb(): Db {
	const dbPath = getDbPath();
	// node:sqlite 不会自动创建父目录，先确保数据目录存在（:memory: 无目录跳过）
	if (dbPath !== ":memory:") {
		mkdirSync(dirname(dbPath), { recursive: true });
	}
	const sqlite = new DatabaseSync(dbPath);
	// WAL 提升并发读性能；外键约束由 node:sqlite 默认开启
	sqlite.exec("PRAGMA journal_mode = WAL");
	return drizzle({ client: sqlite });
}

let _dbInstance: Db | null = null;

/** 数据库实例：首次属性访问时才打开数据库文件（避免只在构建期加载本模块时建库） */
export const db: Db = new Proxy({} as Db, {
	get(_, prop) {
		if (!_dbInstance) {
			_dbInstance = createDb();
		}
		return (
			_dbInstance as unknown as Record<string | number | symbol, unknown>
		)[prop];
	},
});

/**
 * 事务助手：统一 db.transaction 用法，供服务层复用
 *
 * node:sqlite 驱动的事务是**同步**的（'sync' kind）：回调里不能 await，
 * 事务内的 Drizzle 操作须用 .run()/.all()/.get() 终结。含异步操作（bcrypt、
 * 缓存写入等）的事务改用手动 BEGIN/COMMIT，见 init.server.ts。
 */
export function withTransaction<T>(fn: (tx: Tx) => T): T {
	return db.transaction(fn as never) as T;
}
