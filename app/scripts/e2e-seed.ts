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

// 复用/创建 root 管理员。
const [existing] = await db.select().from(adminUser).where(eq(adminUser.username, username)).limit(1);
let adminId;
if (existing !== undefined) {
	adminId = existing.id;
	await db
		.update(adminUser)
		.set({ status: "active", passwordHash: await bcrypt.hash(password, 10), isRoot: true })
		.where(eq(adminUser.id, adminId));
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
}

// 用与登录完全相同的签发逻辑生成 Cookie，确保被测的是真实链路。
const jwt = createJwt({ secret: jwtSecret, logger });
const token = await jwt.signToken({ userId: adminId, username, userType: "admin" });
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
