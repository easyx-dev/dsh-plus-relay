/**
 * 管理员登录与当前管理员查询核心逻辑（纯函数）
 */

import bcrypt from "bcryptjs";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "#/db/index";
import { adminRole, adminUser } from "#/db/schema";
import type {
	AdminLoginResult,
	AdminUser,
} from "#/services/admin-auth/admin-auth.types";
import {
	adminUserCache,
	type CachedAdminUser,
} from "#/services/admin-auth/admin-user.cache";
import { type JwtPayload, jwt } from "#/shared-services/jwt";
import { logger } from "#/shared-services/logger";
import { rateLimiters, retryAfterSeconds } from "#/shared-services/rate-limit";

/** 合并多个角色的权限并去重（未分配角色时返回空数组） */
async function getAdminRolePermissions(
	adminRoleIds: string[],
): Promise<string[]> {
	if (adminRoleIds.length === 0) return [];
	const roles = await db
		.select()
		.from(adminRole)
		.where(
			and(inArray(adminRole.id, adminRoleIds), isNull(adminRole.deletedAt)),
		);
	return [...new Set(roles.flatMap((r) => (r.permissions as string[]) ?? []))];
}

/** 登录失败的统一提示：不区分「用户不存在」与「密码错误」，避免账号枚举。 */
const LOGIN_FAILED_MESSAGE = "用户名或密码错误";

/** 被限流时的提示（带剩余等待秒数，便于操作员判断是不是自己输错了太多次）。 */
function rateLimited(retryAfterMs: number): AdminLoginResult {
	return {
		success: false,
		message: `登录尝试过于频繁，请 ${String(retryAfterSeconds(retryAfterMs))} 秒后重试`,
	};
}

/**
 * 管理员登录逻辑：限流 → 验证用户名密码 → 签发 JWT
 * 调用方（路由 SF）负责设置 Cookie 与传入客户端地址
 *
 * ## 为什么限流在这里而不是中间件里
 *
 * 需要「失败计数」而不是单纯频率：正常操作员输错一两次密码不该被锁，
 * 而连续失败必须退避。计数要在同一条路径上完成读写，因此放在登录逻辑内部；
 * 客户端地址由调用方传入（服务层不读请求上下文）。
 */
export async function adminLogin(
	username: string,
	password: string,
	clientIp?: string,
): Promise<AdminLoginResult> {
	const { loginFailures, loginBurst } = rateLimiters();
	const userKey = `user:${username.trim().toLowerCase()}`;
	const ipKey =
		clientIp === undefined || clientIp === "" ? undefined : `ip:${clientIp}`;
	const failureKeys = ipKey === undefined ? [userKey] : [userKey, ipKey];

	// 前置闸门：封锁中就直接回绝，连库都不查。
	// 不查询也就无法泄露「这个用户名是否存在」——所有情况都得到同一句话。
	for (const key of failureKeys) {
		const verdict = loginFailures.check(key);
		if (verdict.blocked) return rateLimited(verdict.retryAfterMs);
	}
	if (ipKey !== undefined) {
		const burst = loginBurst.consume(ipKey);
		if (!burst.allowed) return rateLimited(burst.retryAfterMs);
	}

	// 任何一种失败都记一次：用户不存在与密码错误必须走同一条记账路径，
	// 否则「被限流」本身就成了账号是否存在的探针。
	const fail = (): AdminLoginResult => {
		for (const key of failureKeys) loginFailures.recordFailure(key);
		return { success: false, message: LOGIN_FAILED_MESSAGE };
	};

	const [user] = await db
		.select()
		.from(adminUser)
		.where(eq(adminUser.username, username))
		.limit(1);

	if (!user || user.deletedAt || user.status !== "active") {
		return fail();
	}

	const valid = await bcrypt.compare(password, user.passwordHash);
	if (!valid) {
		return fail();
	}

	// 登录成功：清掉两个维度的失败计数，免得上一次的手滑影响下一轮。
	for (const key of failureKeys) loginFailures.reset(key);

	await db
		.update(adminUser)
		.set({ lastLoginAt: new Date() })
		.where(eq(adminUser.id, user.id));

	const payload: JwtPayload = {
		userId: user.id,
		username: user.username,
		userType: "admin",
		// 令牌绑定当前密码版本：改密后数据库自增，这份 token 立即失效。
		v: user.tokenVersion,
	};
	const token = await jwt.signToken(payload);

	logger.info({ username: user.username }, "管理员登录成功");
	return {
		success: true,
		user: { id: user.id, username: user.username, email: user.email },
		token,
	};
}

/**
 * 从管理端 JWT token 获取当前登录管理员信息
 * 返回 null 表示未登录或 token 无效
 */
export async function getCurrentAdmin(
	token: string | undefined,
): Promise<AdminUser | null> {
	if (!token) return null;

	const jwtPayload = await jwt.verifyToken(token);
	if (jwtPayload?.userType !== "admin") return null;

	const [user] = await db
		.select()
		.from(adminUser)
		.where(
			and(eq(adminUser.id, jwtPayload.userId), isNull(adminUser.deletedAt)),
		)
		.limit(1);
	if (!user || user.deletedAt || user.status !== "active") return null;
	// 改过密码（或之前被重置过）：这份 token 属于旧版本，按未登录处理。
	if (jwtPayload.v !== user.tokenVersion) return null;

	let roleNames: string[] = [];
	let rolePermissions: string[] = ["**"];
	if (!user.isRoot) {
		// 一次查询同时取角色名与权限码：避免为权限再查一遍 roles
		// 过滤软删除角色，与鉴权路径的 getAdminRolePermissions 保持同一语义
		const roles = await db
			.select()
			.from(adminRole)
			.where(
				and(
					inArray(adminRole.id, user.adminRoleIds),
					isNull(adminRole.deletedAt),
				),
			);
		roleNames = roles.map((r) => r.name);
		rolePermissions = [
			...new Set(roles.flatMap((r) => (r.permissions as string[]) ?? [])),
		];
	}

	return {
		id: user.id,
		username: user.username,
		email: user.email,
		avatar: user.avatar,
		isRoot: user.isRoot,
		roleNames,
		rolePermissions,
		userType: "admin",
	};
}

/**
 * 获取管理员鉴权上下文（登录 + 权限），供鉴权中间件使用
 * 带内存缓存（5 分钟 TTL），isRoot 用户自动拥有全部权限
 */
export async function getAdminUserForAuth(userId: string): Promise<
	| {
			success: true;
			id: string;
			username: string;
			email: string;
			isRoot: boolean;
			rolePermissions: string[];
			/** 当前令牌版本，供调用方与 JWT 载荷比对 */
			tokenVersion: number;
	  }
	| { success: false; reason: "not_found" | "disabled" }
> {
	const cached = adminUserCache.get(userId);
	if (cached) {
		if (cached.status !== "active") {
			return { success: false, reason: "disabled" };
		}
		if (cached.isRoot) {
			return {
				success: true,
				id: cached.id,
				username: cached.username,
				email: cached.email,
				isRoot: true,
				rolePermissions: ["**"],
				tokenVersion: cached.tokenVersion,
			};
		}
		const permissions = await getAdminRolePermissions(cached.adminRoleIds);
		return {
			success: true,
			id: cached.id,
			username: cached.username,
			email: cached.email,
			isRoot: false,
			rolePermissions: permissions,
			tokenVersion: cached.tokenVersion,
		};
	}

	const [user] = await db
		.select()
		.from(adminUser)
		.where(and(eq(adminUser.id, userId), isNull(adminUser.deletedAt)))
		.limit(1);
	if (!user) return { success: false, reason: "not_found" };

	const cacheEntry: CachedAdminUser = {
		id: user.id,
		username: user.username,
		email: user.email,
		avatar: user.avatar,
		isRoot: user.isRoot,
		adminRoleIds: user.adminRoleIds,
		status: user.status,
		tokenVersion: user.tokenVersion,
	};
	adminUserCache.set(userId, cacheEntry);

	if (user.status !== "active") return { success: false, reason: "disabled" };

	let rolePermissions: string[] = [];
	if (user.isRoot) {
		rolePermissions = ["**"];
	} else {
		rolePermissions = await getAdminRolePermissions(user.adminRoleIds);
	}

	return {
		success: true,
		id: user.id,
		username: user.username,
		email: user.email,
		isRoot: user.isRoot,
		rolePermissions,
		tokenVersion: user.tokenVersion,
	};
}

/** 使管理员用户缓存失效（更新/删除/重置密码后调用） */
export function clearAdminUserCache(userId: string): void {
	adminUserCache.delete(userId);
}
