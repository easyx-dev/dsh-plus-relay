/**
 * 数据库迁移测试：迁移目录缺失时的生产 fail-fast 与非生产宽松跳过
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
	mockExistsSync,
	mockMkdirSync,
	mockLogger,
	mockMigrate,
	mockDrizzle,
	mockSqlite,
	mockCtor,
	mockExec,
} = vi.hoisted(() => ({
	mockExistsSync: vi.fn(),
	mockMkdirSync: vi.fn(),
	mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
	mockMigrate: vi.fn(),
	mockDrizzle: vi.fn(() => "migration-db"),
	mockExec: vi.fn(),
	// DatabaseSync 以 `new` 调用：以普通类承载，构造参数由 mockCtor 记录
	mockCtor: vi.fn(),
	mockSqlite: class {
		exec = mockExec;
		constructor(path: string) {
			mockCtor(path);
		}
	},
}));

vi.mock("node:fs", () => ({
	existsSync: mockExistsSync,
	mkdirSync: mockMkdirSync,
}));
vi.mock("#/shared-services/logger", () => ({ logger: mockLogger }));
vi.mock("drizzle-orm/node-sqlite", () => ({ drizzle: mockDrizzle }));
vi.mock("drizzle-orm/node-sqlite/migrator", () => ({
	migrate: mockMigrate,
}));
vi.mock("node:sqlite", () => ({ DatabaseSync: mockSqlite }));

import { runMigrations } from "../migrate";

describe("runMigrations", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("DATABASE_URL", "./data/data.db");
	});

	afterEach(() => {
		// 还原用例内被 stub 的环境变量，避免污染同 worker 内的其他用例
		vi.unstubAllEnvs();
	});

	it("生产环境迁移目录缺失时抛错（fail-fast，不静默跳过）", async () => {
		mockExistsSync.mockReturnValue(false);
		vi.stubEnv("NODE_ENV", "production");

		await expect(runMigrations()).rejects.toThrow("迁移目录不存在");
		expect(mockMigrate).not.toHaveBeenCalled();
	});

	it("非生产环境迁移目录缺失时仅告警跳过", async () => {
		mockExistsSync.mockReturnValue(false);
		vi.stubEnv("NODE_ENV", "development");

		await expect(runMigrations()).resolves.toBeUndefined();
		expect(mockLogger.warn).toHaveBeenCalled();
		expect(mockMigrate).not.toHaveBeenCalled();
	});

	it("迁移目录存在时打开 SQLite 文件并执行迁移", async () => {
		mockExistsSync.mockReturnValue(true);

		await runMigrations();

		// 数据库文件路径来自 DATABASE_URL，父目录不存在时补建
		expect(mockCtor).toHaveBeenCalledWith("./data/data.db");
		expect(mockMkdirSync).toHaveBeenCalledWith("./data", { recursive: true });
		expect(mockExec).toHaveBeenCalledWith("PRAGMA journal_mode = WAL");
		expect(mockMigrate).toHaveBeenCalledWith(
			"migration-db",
			expect.objectContaining({ migrationsTable: "__drizzle_migrations" }),
		);
	});

	it(":memory: 时不创建目录", async () => {
		mockExistsSync.mockReturnValue(true);
		vi.stubEnv("DATABASE_URL", ":memory:");

		await runMigrations();

		expect(mockMkdirSync).not.toHaveBeenCalled();
	});
});
