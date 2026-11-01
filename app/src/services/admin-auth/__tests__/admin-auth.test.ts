/**
 * 管理员登录逻辑测试
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#/shared-services/logger", () => ({
	logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock("bcryptjs", () => ({
	default: { compare: vi.fn(), hash: vi.fn() },
}));

const { mockSignToken } = vi.hoisted(() => ({
	mockSignToken: vi.fn(),
}));

vi.mock("#/shared-services/jwt", () => ({
	jwt: { signToken: mockSignToken },
}));

const { mockDb, mockRows } = vi.hoisted(() => {
	const rows = vi.fn().mockResolvedValue([]);
	const chain: any = {
		from: vi.fn(() => chain),
		where: vi.fn(() => chain),
		orderBy: vi.fn(() => chain),
		limit: vi.fn(() => chain),
		offset: vi.fn(() => chain),
		innerJoin: vi.fn(() => chain),
	};
	Object.defineProperty(chain, "then", {
		value: (onFulfilled: (value: unknown) => unknown) =>
			rows().then(onFulfilled),
	});
	return {
		mockRows: rows,
		mockDb: {
			select: vi.fn(() => chain),
			$count: vi.fn(),
			insert: vi.fn(() => ({ values: vi.fn(() => ({ returning: vi.fn() })) })),
			update: vi.fn(() => ({
				set: vi.fn(() => ({ where: vi.fn() })),
				where: vi.fn(),
			})),
			delete: vi.fn(() => ({ where: vi.fn() })),
		},
	};
});

vi.mock("#/db", () => ({ db: mockDb }));

import bcrypt from "bcryptjs";
import {
	adminLogin,
	getAdminUserForAuth,
} from "#/services/admin-auth/admin-auth.server";
import { adminUserCache } from "#/services/admin-auth/admin-user.cache";
import { resetRateLimiters } from "#/shared-services/rate-limit";

describe("adminLogin", () => {
	const mockUser = {
		id: "admin-1",
		username: "admin",
		email: "admin@test.com",
		passwordHash: "hashed-pw",
		status: "active",
		deletedAt: null,
	};

	beforeEach(() => {
		vi.clearAllMocks();
		// 限流是进程级单例：不重置的话上一个用例的失败次数会漏到下一个用例。
		resetRateLimiters();
	});

	it("正确凭据登录成功，返回 token 和用户信息", async () => {
		mockRows.mockResolvedValue([mockUser]);
		vi.mocked(bcrypt.compare).mockResolvedValue(true as never);
		mockSignToken.mockResolvedValue("jwt-token-abc");

		const result = await adminLogin("admin", "correct-password");

		expect(result.success).toBe(true);
		expect(result.token).toBe("jwt-token-abc");
		expect(result.user).toEqual({
			id: "admin-1",
			username: "admin",
			email: "admin@test.com",
		});
	});

	it("用户不存在返回失败", async () => {
		mockRows.mockResolvedValue([]);

		const result = await adminLogin("nobody", "pw");
		expect(result.success).toBe(false);
		expect(result.message).toBe("用户名或密码错误");
	});

	it("密码错误返回失败", async () => {
		mockRows.mockResolvedValue([mockUser]);
		vi.mocked(bcrypt.compare).mockResolvedValue(false as never);

		const result = await adminLogin("admin", "wrong");
		expect(result.success).toBe(false);
		expect(result.message).toBe("用户名或密码错误");
	});

	it("用户被软删除返回失败", async () => {
		mockRows.mockResolvedValue([{ ...mockUser, deletedAt: new Date() }]);

		const result = await adminLogin("admin", "pw");
		expect(result.success).toBe(false);
	});

	it("用户被禁用返回失败", async () => {
		mockRows.mockResolvedValue([{ ...mockUser, status: "disabled" }]);

		const result = await adminLogin("admin", "pw");
		expect(result.success).toBe(false);
	});

	it("登录成功后更新 lastLoginAt", async () => {
		mockRows.mockResolvedValue([mockUser]);
		vi.mocked(bcrypt.compare).mockResolvedValue(true as never);
		mockSignToken.mockResolvedValue("token");

		await adminLogin("admin", "pw");

		expect(mockDb.update).toHaveBeenCalled();
	});

	it("签发时把账号当前的令牌版本写进载荷", async () => {
		mockRows.mockResolvedValue([{ ...mockUser, tokenVersion: 3 }]);
		vi.mocked(bcrypt.compare).mockResolvedValue(true as never);
		mockSignToken.mockResolvedValue("token");

		await adminLogin("admin", "pw");

		expect(mockSignToken).toHaveBeenCalledWith(
			expect.objectContaining({ v: 3 }),
		);
	});
});

describe("adminLogin 限流", () => {
	const mockUser = {
		id: "admin-1",
		username: "admin",
		email: "admin@test.com",
		passwordHash: "hashed-pw",
		status: "active",
		deletedAt: null,
		tokenVersion: 0,
	};

	beforeEach(() => {
		vi.clearAllMocks();
		resetRateLimiters();
	});

	it("连续失败达到阈值后封锁，且封锁期间不再查库", async () => {
		mockRows.mockResolvedValue([mockUser]);
		vi.mocked(bcrypt.compare).mockResolvedValue(false as never);

		for (let attempt = 0; attempt < 5; attempt += 1) {
			await adminLogin("admin", "wrong");
		}
		const selectsBefore = mockDb.select.mock.calls.length;

		const blocked = await adminLogin("admin", "wrong");

		expect(blocked.success).toBe(false);
		expect(blocked.message).toContain("过于频繁");
		// 封锁判定在查库之前：不查库也就无从泄露「这个账号是否存在」。
		expect(mockDb.select.mock.calls.length).toBe(selectsBefore);
	});

	it("用户不存在同样计入失败（不泄露账号是否存在）", async () => {
		mockRows.mockReset().mockResolvedValue([]);

		for (let attempt = 0; attempt < 5; attempt += 1) {
			await adminLogin("ghost", "x");
		}

		const blocked = await adminLogin("ghost", "x");
		expect(blocked.message).toContain("过于频繁");
	});

	it("登录成功后清零失败计数", async () => {
		mockRows.mockResolvedValue([mockUser]);
		vi.mocked(bcrypt.compare).mockResolvedValueOnce(false as never);
		await adminLogin("admin", "wrong");

		vi.mocked(bcrypt.compare).mockResolvedValue(true as never);
		mockSignToken.mockResolvedValue("token");
		const ok = await adminLogin("admin", "right");
		expect(ok.success).toBe(true);

		// 计数已清零：再错 4 次（低于阈值 5）仍应拿到普通失败提示而不是封锁。
		vi.mocked(bcrypt.compare).mockResolvedValue(false as never);
		for (let attempt = 0; attempt < 4; attempt += 1) {
			const result = await adminLogin("admin", "wrong");
			expect(result.message).toBe("用户名或密码错误");
		}
	});

	it("同一地址的登录请求按频率限制（bcrypt 是 CPU 成本）", async () => {
		mockRows.mockResolvedValue([mockUser]);
		vi.mocked(bcrypt.compare).mockResolvedValue(true as never);
		mockSignToken.mockResolvedValue("token");

		// 全部成功登录：失败计数每次都被清零，能触发的只剩「每地址 30 次/10 分钟」。
		for (let attempt = 0; attempt < 30; attempt += 1) {
			const ok = await adminLogin("admin", "pw", "203.0.113.9");
			expect(ok.success).toBe(true);
		}

		const blocked = await adminLogin("admin", "pw", "203.0.113.9");
		expect(blocked.success).toBe(false);
		expect(blocked.message).toContain("过于频繁");
	});
});

describe("getAdminUserForAuth", () => {
	const cachedUser = {
		id: "admin-1",
		username: "admin",
		email: "admin@test.com",
		avatar: null,
		isRoot: false,
		adminRoleIds: ["role-1"],
		status: "active",
		tokenVersion: 0,
	};

	beforeEach(() => {
		vi.clearAllMocks();
		adminUserCache.clear();
	});

	it("缓存命中且未启用时返回 disabled", async () => {
		adminUserCache.set("admin-1", { ...cachedUser, status: "disabled" });

		const result = await getAdminUserForAuth("admin-1");

		expect(result).toEqual({ success: false, reason: "disabled" });
		expect(mockDb.select).not.toHaveBeenCalled();
	});

	it("缓存命中且是 root 用户时返回通配权限", async () => {
		adminUserCache.set("admin-1", { ...cachedUser, isRoot: true });

		const result = await getAdminUserForAuth("admin-1");

		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.isRoot).toBe(true);
			expect(result.rolePermissions).toEqual(["**"]);
		}
		expect(mockDb.select).not.toHaveBeenCalled();
	});

	it("缓存命中且非 root 时合并角色权限并去重", async () => {
		adminUserCache.set("admin-1", cachedUser);
		mockRows.mockResolvedValue([
			{ id: "role-1", permissions: ["news:view", "news:create"] },
			{ id: "role-2", permissions: ["news:view", "dict:view"] },
		]);

		const result = await getAdminUserForAuth("admin-1");

		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.rolePermissions).toEqual([
				"news:view",
				"news:create",
				"dict:view",
			]);
		}
	});

	it("缓存命中且无角色时权限为空数组", async () => {
		adminUserCache.set("admin-1", { ...cachedUser, adminRoleIds: [] });

		const result = await getAdminUserForAuth("admin-1");

		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.rolePermissions).toEqual([]);
		}
		expect(mockDb.select).not.toHaveBeenCalled();
	});

	it("缓存未命中且用户不存在时返回 not_found", async () => {
		mockRows.mockReset().mockResolvedValue([]);

		const result = await getAdminUserForAuth("ghost");

		expect(result).toEqual({ success: false, reason: "not_found" });
	});

	it("缓存未命中且用户未启用时返回 disabled", async () => {
		mockRows
			.mockReset()
			.mockResolvedValue([{ ...cachedUser, status: "disabled" }]);

		const result = await getAdminUserForAuth("admin-1");

		expect(result).toEqual({ success: false, reason: "disabled" });
	});

	it("缓存未命中且是 root 用户时返回通配权限并写入缓存", async () => {
		mockRows.mockReset().mockResolvedValue([{ ...cachedUser, isRoot: true }]);

		const result = await getAdminUserForAuth("admin-1");

		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.rolePermissions).toEqual(["**"]);
		}
		expect(adminUserCache.has("admin-1")).toBe(true);
		// root 用户只查用户本身，不查询角色表
		expect(mockDb.select).toHaveBeenCalledTimes(1);
	});

	it("缓存未命中且非 root 时查询角色合并权限", async () => {
		// 先查用户（存在），再查角色权限
		mockRows
			.mockReset()
			.mockResolvedValueOnce([cachedUser])
			.mockResolvedValue([{ id: "role-1", permissions: ["news:view"] }]);

		const result = await getAdminUserForAuth("admin-1");

		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.rolePermissions).toEqual(["news:view"]);
		}
	});
});
