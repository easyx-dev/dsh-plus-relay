/**
 * 端到端验证的前置数据准备：创建一个 root 管理员，并**走生产路径**绑定一台设备。
 *
 * 输出 JSON 到 argv 指定的文件，供 shell 脚本读取：
 *   { adminCookie, adminId, deviceId, deviceKey }
 *
 * ## 为什么不再签发注册码
 *
 * 插件接入只有一条通道：设备码绑定（`startBind → approveBind → pollBind`）。
 * 本脚本直接 import 同一批服务函数，因此造出来的设备与真实用户绑出来的**完全等价**
 * （同一张表、同样归属、同样的密钥格式），不需要任何旁路端点。
 *
 * 之所以用脚本直接写库而不是走 HTTP：管理端初始化与浏览器登录需要一整套表单，
 * 而这些数据在这里只是验证的起点，不是被测对象。
 */

import { writeFileSync } from "node:fs";
import bcrypt from "bcryptjs";
import { eq } from "drizzle-orm";
import { COOKIE_NAMES } from "../src/constants/cookie-names.ts";
import { db } from "../src/db/index.ts";
import { adminUser } from "../src/db/schema/index.ts";
import {
	approveBind,
	pollBind,
	startBind,
} from "../src/services/device/device-bind.server.ts";
import { createJwt } from "../src/shared-services/jwt/index.ts";
import { logger } from "../src/shared-services/logger/index.ts";

const username = process.env.E2E_ADMIN_USER ?? "e2e-admin";
const password = process.env.E2E_ADMIN_PASS ?? "e2e-password-123";
const deviceName = process.env.E2E_DEVICE_NAME ?? "e2e-machine";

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
	.select({
		id: adminUser.id,
		username: adminUser.username,
		tokenVersion: adminUser.tokenVersion,
	})
	.from(adminUser)
	.where(eq(adminUser.isRoot, true))
	.limit(1);

let adminId: string;
let cookieUsername: string;
/** 令牌版本必须与该账号当前版本一致，否则签出来的 Cookie 会被鉴权判为旧令牌。 */
let adminTokenVersion = 0;

if (existingRoot !== undefined) {
	adminId = existingRoot.id;
	cookieUsername = existingRoot.username;
	adminTokenVersion = existingRoot.tokenVersion;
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
	v: adminTokenVersion,
});
const adminCookie = `${COOKIE_NAMES.ADMIN_TOKEN}=${token}`;

// 走生产路径绑一台设备：插件申请码 → 管理员批准 → 插件领取密钥。
// 单人部署下设备归属人就是 root 管理员，不需要额外的客户端账号。
const started = await startBind({ deviceName, platform: process.platform });
const approved = await approveBind(started.code, adminId);
if (!approved) throw new Error("批准设备绑定失败");
const claimed = await pollBind(started.code);
if (claimed.state !== "approved") {
	throw new Error(`领取设备密钥失败：${claimed.state}`);
}

logger.info({ deviceId: claimed.deviceId }, "验证用设备已绑定");

const outPath = process.argv[2];
if (outPath === undefined || outPath === "") {
	throw new Error("用法：tsx scripts/e2e-seed.ts <输出文件路径>");
}
writeFileSync(
	outPath,
	JSON.stringify({
		adminCookie,
		adminId,
		deviceId: claimed.deviceId,
		deviceKey: claimed.deviceKey,
	}),
	{ encoding: "utf8", mode: 0o600 },
);

// 显式关闭连接池，否则脚本不会退出。
process.exit(0);
