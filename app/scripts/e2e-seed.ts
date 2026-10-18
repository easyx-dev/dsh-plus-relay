/**
 * 端到端验证的前置数据准备：创建一个 root 管理员，并签发一个设备注册码。
 *
 * 输出 JSON 到 stdout，供 shell 脚本读取：
 *   { adminCookie, enrollCode, publicHost }
 *
 * 之所以用脚本直接写库而不是走 HTTP：管理端初始化接口需要一整套表单与会话，
 * 而这些数据在这里只是验证的起点，不是被测对象。
 */

import bcrypt from "bcryptjs";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../src/db/index.ts";
import { adminUser, tunnelDevice } from "../src/db/schema/index.ts";
import { issueEnrollCode } from "../src/services/tunnel/tunnel-device.server.ts";
import { createJwt } from "../src/shared-services/jwt/index.ts";
import { logger } from "../src/shared-services/logger/index.ts";
import { COOKIE_NAMES } from "../src/constants/cookie-names.ts";

const publicHost = process.env.E2E_PUBLIC_HOST ?? "dev.example";
const username = process.env.E2E_ADMIN_USER ?? "e2e-admin";
const password = process.env.E2E_ADMIN_PASS ?? "e2e-password-123";

const jwtSecret = process.env.JWT_SECRET;
if (jwtSecret === undefined || jwtSecret === "") {
	throw new Error("缺少 JWT_SECRET");
}

/*
 * 取得一个 root 管理员，用于签发验证用的 Cookie。
 *
 * ## 为什么优先复用既有 root，而不是新建一个
 *
 * 数据库上有 `idx_admin_user_single_root`（`UNIQUE (is_root) WHERE is_root = true`），
 * 即**全库只能有一个 root**。因此「新建 root」在已有正式超管的库上必然失败，
 * 报的是唯一约束冲突。
 *
 * 更严重的是：早期实现允许按用户名复用，并把该账号的**密码重置**为验证口令。
 * 若它恰好命中正式超管（例如用户名同为 `admin`），就会悄悄改掉真实密码。
 *
 * 因此规则是：
 *   1. 已有 root → **原样复用，绝不修改密码**（只签发一个 Cookie）
 *   2. 没有 root → 新建验证用的 root（全新库，例如 CI 里跑迁移之后）
 *
 * 这样验证在任何库上都能跑，且对正式账号零副作用。
 */
const [existingRoot] = await db
	.select({ id: adminUser.id, username: adminUser.username })
	.from(adminUser)
	.where(eq(adminUser.isRoot, true))
	.limit(1);

let adminId: string;
let cookieUsername: string;

if (existingRoot !== undefined) {
	adminId = existingRoot.id;
	cookieUsername = existingRoot.username;
	logger.info(
		{ username: existingRoot.username },
		"复用既有的 root 管理员（不改动其密码）",
	);
} else {
	const [created] = await db
		.insert(adminUser)
		.values({
			username,
			email: `${username}@example.invalid`,
			passwordHash: await bcrypt.hash(password, 10),
			isRoot: true,
			status: "active",
			adminRoleIds: [],
		})
		.returning({ id: adminUser.id });
	if (created === undefined) throw new Error("创建管理员失败");
	adminId = created.id;
	cookieUsername = username;
}

// 用与登录完全相同的签发逻辑生成 Cookie，确保被测的是真实链路。
const jwt = createJwt({ secret: jwtSecret, logger });
const token = await jwt.signToken({
	userId: adminId,
	username: cookieUsername,
	userType: "admin",
});
const adminCookie = `${COOKIE_NAMES.ADMIN_TOKEN}=${token}`;

// 清理上一次验证留下的设备：publicHost 上有「未删除唯一」约束，
// 残留会让本次注册必然失败，使验证不可重复。只清理本验证用的 authority。
await db
	.update(tunnelDevice)
	.set({ deletedAt: new Date(), status: "revoked" })
	.where(and(eq(tunnelDevice.publicHost, publicHost), isNull(tunnelDevice.deletedAt)));

// 签发一个设备注册码（一次性、短时）。
const issued = await issueEnrollCode({
	expectedName: "e2e-machine",
	publicHost,
	ttlMinutes: 10,
	createdBy: adminId,
});

// 写到 argv 指定的文件而不是 stdout：应用日志也走 stdout，
// 混在一起会让调用方难以可靠地取出 JSON。
const outPath = process.argv[2];
if (outPath === undefined || outPath === "") {
	throw new Error("用法：tsx scripts/e2e-seed.ts <输出文件路径>");
}
const { writeFileSync } = await import("node:fs");
writeFileSync(
	outPath,
	JSON.stringify({ adminCookie, enrollCode: issued.code, publicHost, adminId }),
	{ encoding: "utf8", mode: 0o600 },
);

// 显式关闭连接池，否则脚本不会退出。
process.exit(0);
