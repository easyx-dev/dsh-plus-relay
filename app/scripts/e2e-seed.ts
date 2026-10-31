/**
 * 端到端验证的前置数据准备：创建一个 root 管理员、一个客户端用户，并**走生产路径**
 * 绑定一台设备。
 *
 * 输出 JSON 到 argv 指定的文件，供 shell 脚本读取：
 *   { adminCookie, clientUserId, clientUserToken, deviceId, deviceKey }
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
import { adminUser, clientUser } from "../src/db/schema/index.ts";
import {
	approveBind,
	pollBind,
	startBind,
} from "../src/services/tunnel/tunnel-bind.server.ts";
import { createJwt } from "../src/shared-services/jwt/index.ts";
import { logger } from "../src/shared-services/logger/index.ts";

const username = process.env.E2E_ADMIN_USER ?? "e2e-admin";
const password = process.env.E2E_ADMIN_PASS ?? "e2e-password-123";
const clientUsername = process.env.E2E_CLIENT_USER ?? "e2e-client";
const clientPassword = process.env.E2E_CLIENT_PASS ?? "e2e-client-password";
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

/**
 * 取（或建）验证用的客户端用户。
 *
 * 复用而不是新建：客户端用户表有唯一用户名/邮箱约束，反复建会撞约束；
 * 设备归属只要求「有一个真实账号」，不需要每次都是新账号。
 *
 * 已存在时**重置密码**为验证口令——与 root 不同，这个账号是本脚本自己
 * 用的命名空间（`e2e-client`），不会命中正式用户；若不重置，上一次运行留下的
 * 随机口令会让本次登录失败。
 */
async function ensureClientUser(): Promise<string> {
	const [existing] = await db
		.select({ id: clientUser.id })
		.from(clientUser)
		.where(eq(clientUser.username, clientUsername))
		.limit(1);

	if (existing !== undefined) {
		await db
			.update(clientUser)
			.set({
				passwordHash: await bcrypt.hash(clientPassword, 10),
				status: "active",
				deletedAt: null,
			})
			.where(eq(clientUser.id, existing.id));
		return existing.id;
	}

	const [created] = await db
		.insert(clientUser)
		.values({
			username: clientUsername,
			email: `${clientUsername}@example.invalid`,
			passwordHash: await bcrypt.hash(clientPassword, 10),
			clientRoleIds: [],
			status: "active",
			emailVerified: true,
		})
		.returning({ id: clientUser.id });
	if (created === undefined) throw new Error("创建客户端用户失败");
	return created.id;
}

const clientUserId = await ensureClientUser();

// 直接签一份客户端 JWT（与登录接口同一套 jwt 实例与载荷）。
// 不走 `clientLogin`：它会连带加载 captcha 模块，而后者读 `import.meta.env.DEV`，
// 在纯 tsx 环境下不存在。探针要的只是「一个已登录的客户端用户」这个身份。
const clientUserToken = await jwt.signToken({
	userId: clientUserId,
	username: clientUsername,
	userType: "client",
});

// 走生产路径绑一台设备：插件申请码 → 用户批准 → 插件领取密钥。
const started = await startBind({ deviceName, platform: process.platform });
const approved = await approveBind(started.code, clientUserId);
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
		clientUserId,
		clientUserToken,
		clientUsername,
		deviceId: claimed.deviceId,
		deviceKey: claimed.deviceKey,
	}),
	{ encoding: "utf8", mode: 0o600 },
);

// 显式关闭连接池，否则脚本不会退出。
process.exit(0);
