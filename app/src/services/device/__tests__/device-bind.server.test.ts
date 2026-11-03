/**
 * 设备绑定服务测试：设备码的生成、状态查询、批准与领取。
 *
 * 这是设备接入的**唯一**通道（管理端不再签发注册码），因此这里钉住它的四条
 * 安全性质：只存哈希、一次性、短时、批准必须带用户；外加一条流程性质——
 * 领取时原子占用，并发轮询只有一个能拿到密钥。
 *
 * 只 mock `#/db`：被测的是服务自己的状态机，SQL 语义由数据库保证。
 */

import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#/shared-services/logger", () => ({
	logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const { mockDb, mockSelectRows, mockUpdateReturning, mockInsertReturning } =
	vi.hoisted(() => {
		const selectRows = vi.fn().mockResolvedValue([]);
		const updateReturning = vi.fn().mockResolvedValue([]);
		const insertReturning = vi.fn().mockResolvedValue([{ id: "device-new" }]);

		/** 既能 await、也能链式取结果的查询构造器。 */
		const selectChain: Record<string, unknown> = {};
		for (const method of ["from", "where", "orderBy", "limit", "offset"]) {
			selectChain[method] = vi.fn(() => selectChain);
		}
		Object.defineProperty(selectChain, "then", {
			value: (onFulfilled: (value: unknown) => unknown) =>
				selectRows().then(onFulfilled),
		});

		/** update(...).set(...).where(...)，where 可 await 或继续 .returning()。 */
		const updateWhere: Record<string, unknown> = {
			returning: updateReturning,
		};
		Object.defineProperty(updateWhere, "then", {
			value: (onFulfilled: (value: unknown) => unknown) =>
				Promise.resolve(undefined).then(onFulfilled),
		});

		const deleteWhere: Record<string, unknown> = {
			catch: vi.fn(),
		};
		Object.defineProperty(deleteWhere, "then", {
			value: (onFulfilled: (value: unknown) => unknown) =>
				Promise.resolve(undefined).then(onFulfilled),
		});

		const insertValues: Record<string, unknown> = {
			returning: insertReturning,
		};
		Object.defineProperty(insertValues, "then", {
			value: (onFulfilled: (value: unknown) => unknown) =>
				Promise.resolve(undefined).then(onFulfilled),
		});

		return {
			mockSelectRows: selectRows,
			mockUpdateReturning: updateReturning,
			mockInsertReturning: insertReturning,
			mockDb: {
				select: vi.fn(() => selectChain),
				insert: vi.fn(() => ({ values: vi.fn(() => insertValues) })),
				update: vi.fn(() => ({
					set: vi.fn(() => ({ where: vi.fn(() => updateWhere) })),
				})),
				delete: vi.fn(() => ({ where: vi.fn(() => deleteWhere) })),
			},
		};
	});

vi.mock("#/db", () => ({ db: mockDb }));

import {
	approveBind,
	inspectBind,
	pollBind,
	startBind,
} from "../device-bind.server";

/** sha256 十六进制，与服务层内部一致。 */
function hash(secret: string): string {
	return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** 造一条“尚未批准”的设备码记录。 */
function pendingRecord(code: string) {
	return {
		id: "bind-1",
		codeHash: hash(code.toUpperCase()),
		codePrefix: code.slice(0, 4),
		requestedName: "target-machine",
		platform: "darwin",
		dshVersion: "1.0.0",
		expiresAt: new Date(Date.now() + 60_000),
		approvedByUserId: null,
		approvedAt: null,
		claimedAt: null,
		deviceId: null,
		// 默认不带安装标识：多数用例验的是「每次都新建」的历史行为。
		installationId: null,
		createdAt: new Date(),
		updatedAt: new Date(),
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	mockSelectRows.mockResolvedValue([]);
	mockUpdateReturning.mockResolvedValue([]);
	mockInsertReturning.mockResolvedValue([{ id: "device-new" }]);
});

describe("startBind", () => {
	it("生成 4 组设备码与根路径的授权页地址", async () => {
		const started = await startBind({ deviceName: "target-machine" });

		expect(started.code).toMatch(
			/^[2-9A-HJKMNP-Z]{4}(-[2-9A-HJKMNP-Z]{4}){3}$/u,
		);
		expect(started.verifyPath).toBe(
			`/bind?code=${encodeURIComponent(started.code)}`,
		);
		// 设备码默认 10 分钟失效：允许 1 分钟误差（测试耗时/时钟粒度）。
		const ttlMs = started.expiresAt.getTime() - Date.now();
		expect(ttlMs).toBeGreaterThan(9 * 60_000);
		expect(ttlMs).toBeLessThanOrEqual(10 * 60_000);
	});

	it("入库的是哈希而不是明文设备码", async () => {
		const started = await startBind({ deviceName: "target-machine" });
		const valuesArg = mockDb.insert.mock.results[0]?.value.values.mock
			.calls[0]?.[0] as { codeHash: string; requestedName: string };

		expect(valuesArg.codeHash).toBe(hash(started.code));
		expect(valuesArg.codeHash).not.toContain(started.code);
		expect(valuesArg.requestedName).toBe("target-machine");
	});

	it("设备名为空时回落为「未命名设备」", async () => {
		await startBind({ deviceName: "   " });
		const valuesArg = mockDb.insert.mock.results[0]?.value.values.mock
			.calls[0]?.[0] as { requestedName: string };
		expect(valuesArg.requestedName).toBe("未命名设备");
	});
});

describe("inspectBind", () => {
	it("设备码不存在时返回 undefined", async () => {
		mockSelectRows.mockResolvedValueOnce([]);
		await expect(inspectBind("AAAA-BBBB-CCCC-DDDD")).resolves.toBeUndefined();
	});

	it("返回展示信息与是否已批准", async () => {
		const record = pendingRecord("AAAA-BBBB-CCCC-DDDD");
		mockSelectRows.mockResolvedValueOnce([record]);

		const status = await inspectBind("AAAA-BBBB-CCCC-DDDD");
		expect(status).toMatchObject({
			valid: true,
			approved: false,
			requestedName: "target-machine",
			platform: "darwin",
		});
	});

	it("已过期或已领取的设备码视为不存在", async () => {
		const expired = {
			...pendingRecord("AAAA-BBBB-CCCC-DDDD"),
			expiresAt: new Date(Date.now() - 1),
		};
		mockSelectRows.mockResolvedValueOnce([expired]);
		await expect(inspectBind("AAAA-BBBB-CCCC-DDDD")).resolves.toBeUndefined();

		const claimed = {
			...pendingRecord("AAAA-BBBB-CCCC-DDDD"),
			claimedAt: new Date(),
		};
		mockSelectRows.mockResolvedValueOnce([claimed]);
		await expect(inspectBind("AAAA-BBBB-CCCC-DDDD")).resolves.toBeUndefined();
	});
});

describe("approveBind", () => {
	it("不存在或已失效时返回 false（不写库）", async () => {
		mockSelectRows.mockResolvedValueOnce([]);
		await expect(approveBind("AAAA-BBBB-CCCC-DDDD", "user-1")).resolves.toBe(
			false,
		);
		expect(mockDb.update).not.toHaveBeenCalled();
	});

	it("未批准时写入归属用户", async () => {
		mockSelectRows.mockResolvedValueOnce([
			pendingRecord("AAAA-BBBB-CCCC-DDDD"),
		]);
		await expect(approveBind("AAAA-BBBB-CCCC-DDDD", "user-1")).resolves.toBe(
			true,
		);
		expect(mockDb.update).toHaveBeenCalledTimes(1);
	});

	it("同一用户重复批准幂等为 true，且不再写库", async () => {
		const approved = {
			...pendingRecord("AAAA-BBBB-CCCC-DDDD"),
			approvedByUserId: "user-1",
			approvedAt: new Date(),
		};
		mockSelectRows.mockResolvedValueOnce([approved]);
		await expect(approveBind("AAAA-BBBB-CCCC-DDDD", "user-1")).resolves.toBe(
			true,
		);
		expect(mockDb.update).not.toHaveBeenCalled();
	});

	it("已被他人批准时返回 false", async () => {
		const approved = {
			...pendingRecord("AAAA-BBBB-CCCC-DDDD"),
			approvedByUserId: "user-2",
			approvedAt: new Date(),
		};
		mockSelectRows.mockResolvedValueOnce([approved]);
		await expect(approveBind("AAAA-BBBB-CCCC-DDDD", "user-1")).resolves.toBe(
			false,
		);
		expect(mockDb.update).not.toHaveBeenCalled();
	});
});

describe("pollBind", () => {
	it("无效设备码返回 gone", async () => {
		mockSelectRows.mockResolvedValueOnce([]);
		await expect(pollBind("AAAA-BBBB-CCCC-DDDD")).resolves.toEqual({
			state: "gone",
		});
	});

	it("未批准返回 pending（不提前签发密钥）", async () => {
		mockSelectRows.mockResolvedValueOnce([
			pendingRecord("AAAA-BBBB-CCCC-DDDD"),
		]);
		await expect(pollBind("AAAA-BBBB-CCCC-DDDD")).resolves.toEqual({
			state: "pending",
		});
		expect(mockDb.insert).not.toHaveBeenCalled();
	});

	it("批准后原子领取：签发密钥、建归属设备、只回一次明文", async () => {
		const record = {
			...pendingRecord("AAAA-BBBB-CCCC-DDDD"),
			approvedByUserId: "user-1",
			approvedAt: new Date(),
		};
		mockSelectRows.mockResolvedValueOnce([record]);
		mockUpdateReturning.mockResolvedValueOnce([{ id: "bind-1" }]);

		const result = await pollBind("AAAA-BBBB-CCCC-DDDD");
		expect(result.state).toBe("approved");
		if (result.state !== "approved") throw new Error("unreachable");
		expect(result.deviceId).toBe("device-new");
		expect(result.deviceKey.length).toBeGreaterThan(20);

		// 设备行里只存密钥哈希与名称，不存明文。
		const deviceValues = mockDb.insert.mock.results[0]?.value.values.mock
			.calls[0]?.[0] as {
			keyHash: string;
			name: string;
		};
		expect(deviceValues.keyHash).toBe(hash(result.deviceKey));
		expect(deviceValues.name).toBe("target-machine");
	});

	it("并发领取只有一个成功：占用失败即视为 gone", async () => {
		const record = {
			...pendingRecord("AAAA-BBBB-CCCC-DDDD"),
			approvedByUserId: "user-1",
			approvedAt: new Date(),
		};
		mockSelectRows.mockResolvedValueOnce([record]);
		// 条件更新影响 0 行 = 已被别的请求领走。
		mockUpdateReturning.mockResolvedValueOnce([]);

		await expect(pollBind("AAAA-BBBB-CCCC-DDDD")).resolves.toEqual({
			state: "gone",
		});
		expect(mockDb.insert).not.toHaveBeenCalled();
	});
});
/**
 * 同一份 DSH 安装重绑时应复用原设备。
 *
 * 没有这条性质时，每次重绑都会新建一台设备：`/d/<id>/` 地址变了、管理端
 * 堆出一串同名的幽灵设备。这里钉住三条边界：复用、轮换密钥、不复活 revoked。
 */
describe("pollBind 的安装标识复用", () => {
	const approvedRecord = (installationId: string | null) => ({
		...pendingRecord("AAAA-BBBB-CCCC-DDDD"),
		approvedByUserId: "user-1",
		approvedAt: new Date(),
		installationId,
	});

	it("同一 installationId 复用原设备 id，且不新建", async () => {
		mockSelectRows
			.mockResolvedValueOnce([approvedRecord("inst-1")]) // findFreshBind
			.mockResolvedValueOnce([{ id: "device-existing" }]); // findReusableDevice
		mockUpdateReturning.mockResolvedValueOnce([{ id: "bind-1" }]);

		const result = await pollBind("AAAA-BBBB-CCCC-DDDD");
		expect(result.state).toBe("approved");
		if (result.state !== "approved") throw new Error("unreachable");
		expect(result.deviceId).toBe("device-existing");
		// 关键：没有插入新设备行。
		expect(mockDb.insert).not.toHaveBeenCalled();
	});

	it("复用时轮换密钥并清掉旧的在线痕迹", async () => {
		mockSelectRows
			.mockResolvedValueOnce([approvedRecord("inst-1")])
			.mockResolvedValueOnce([{ id: "device-existing" }]);
		mockUpdateReturning.mockResolvedValueOnce([{ id: "bind-1" }]);

		const result = await pollBind("AAAA-BBBB-CCCC-DDDD");
		if (result.state !== "approved") throw new Error("unreachable");

		// 找到对设备表的那次 update（对 bind code 的那次没有 keyHash）。
		const patches = mockDb.update.mock.results
			.map((r) => r.value.set.mock.calls[0]?.[0])
			.filter((p) => p !== undefined && p.keyHash !== undefined) as {
			keyHash: string;
			lastSeenAt: unknown;
		}[];
		expect(patches.length).toBe(1);
		expect(patches[0]?.keyHash).toBe(hash(result.deviceKey));
		expect(patches[0]?.lastSeenAt).toBeNull();
	});

	it("没有 installationId（旧版插件）时仍然新建", async () => {
		mockSelectRows.mockResolvedValueOnce([approvedRecord(null)]);
		mockUpdateReturning.mockResolvedValueOnce([{ id: "bind-1" }]);

		const result = await pollBind("AAAA-BBBB-CCCC-DDDD");
		expect(result.state).toBe("approved");
		if (result.state !== "approved") throw new Error("unreachable");
		expect(result.deviceId).toBe("device-new");
		expect(mockDb.insert).toHaveBeenCalled();
	});

	it("无可复用设备（如原设备已吊销）时新建，不复活吊销态", async () => {
		mockSelectRows
			.mockResolvedValueOnce([approvedRecord("inst-1")])
			.mockResolvedValueOnce([]); // 复用查询无结果
		mockUpdateReturning.mockResolvedValueOnce([{ id: "bind-1" }]);

		const result = await pollBind("AAAA-BBBB-CCCC-DDDD");
		expect(result.state).toBe("approved");
		// 新建而不是复用——吊销语义不被重绑悄悄抹掉。
		expect(mockDb.insert).toHaveBeenCalled();
	});
});
