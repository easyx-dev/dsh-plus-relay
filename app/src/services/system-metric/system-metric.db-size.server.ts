/**
 * 数据库占用查询（SQLite 方言）：库文件总量与各表（含索引）占用
 * 方言相关 SQL 集中于此，衍生项目切换 MySQL / PostgreSQL 时仅需改写本文件
 *
 * SQLite 没有 pg_relation_size 这类函数：
 *   - 总大小 = 页数 × 页大小（pragma_page_count / pragma_page_size）
 *   - 单表占用靠 `dbstat` 虚拟表；索引页按 sqlite_master 里的 tbl_name 归到所属表
 * 运行时不支持 dbstat 时降级为空列表（页面上表现为「不展示表级明细」）。
 */
import { sql } from "drizzle-orm";
import { db } from "#/db";
import type { TableSizeEntry } from "./system-metric.types";

/** dbstat 虚拟表不可用（运行时不支持）时的错误判定 */
function isDbstatUnavailable(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return message.includes("dbstat");
}

/** 查询当前数据库总大小（字节） */
export async function getDatabaseTotalBytes(): Promise<number> {
	const rows = await db.all<{ size: number }>(sql`
		SELECT (SELECT * FROM pragma_page_count()) * (SELECT * FROM pragma_page_size()) AS size
	`);
	return Number(rows[0]?.size ?? 0);
}

/**
 * 查询各表占用（表数据 / 索引 / 合计，按合计降序）
 *
 * 索引在 dbstat 里是按索引名单独统计的一行；这里用 sqlite_master 的
 * `tbl_name` 把索引页归并回所属表，使「表占用」包含其全部索引。
 */
export async function getTableSizes(): Promise<TableSizeEntry[]> {
	try {
		const rows = await db.all<{
			table_name: string;
			table_bytes: number;
			index_bytes: number;
			total_bytes: number;
		}>(sql`
			WITH tab AS (
				SELECT name FROM sqlite_master
				 WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
			),
			pages AS (
				SELECT dbstat.name AS page_owner, dbstat.pgsize AS pgsize
				  FROM dbstat
				 WHERE dbstat.name NOT LIKE 'sqlite_%'
			),
			owner AS (
				SELECT t.name AS table_name, t.name AS page_owner, 0 AS is_index FROM tab t
				UNION ALL
				SELECT m.tbl_name AS table_name, m.name AS page_owner, 1 AS is_index
				  FROM sqlite_master m
				  JOIN tab t ON t.name = m.tbl_name
				 WHERE m.type = 'index' AND m.name NOT LIKE 'sqlite_%'
			)
			SELECT o.table_name AS table_name,
			       COALESCE(SUM(CASE WHEN o.is_index = 0 THEN p.pgsize ELSE 0 END), 0) AS table_bytes,
			       COALESCE(SUM(CASE WHEN o.is_index = 1 THEN p.pgsize ELSE 0 END), 0) AS index_bytes,
			       COALESCE(SUM(p.pgsize), 0) AS total_bytes
			  FROM owner o
			  LEFT JOIN pages p ON p.page_owner = o.page_owner
			 GROUP BY o.table_name
			 ORDER BY total_bytes DESC
		`);
		return rows.map((row) => ({
			tableName: row.table_name,
			tableBytes: Number(row.table_bytes ?? 0),
			indexBytes: Number(row.index_bytes ?? 0),
			totalBytes: Number(row.total_bytes ?? 0),
		}));
	} catch (error) {
		if (isDbstatUnavailable(error)) return [];
		throw error;
	}
}
