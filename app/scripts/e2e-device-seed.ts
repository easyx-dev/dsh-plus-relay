/**
 * 第 2b / 2c 步验证的数据准备：造一台专用设备，输出其 id 与密钥。
 *
 * 走与真实用户完全相同的路径（`startBind → approveBind → pollBind`），
 * 而不是任何旁路端点——这样探针验的就是发货路径，而不是一个只存在于测试里的入口。
 *
 * 单人部署下设备归属人就是管理员，因此这里按需取（或建）一个管理员账号。
 *
 * 用法：tsx scripts/e2e-device-seed.ts <输出文件路径>
 */

import { writeFileSync } from "node:fs";
import { db } from "../src/db/index.ts";
import { adminUser } from "../src/db/schema/index.ts";
import {
	approveBind,
	pollBind,
	startBind,
} from "../src/services/device/device-bind.server.ts";
import { logger } from "../src/shared-services/logger/index.ts";

const outPath = process.argv[2];
if (outPath === undefined || outPath === "") {
	throw new Error("用法：tsx scripts/e2e-device-seed.ts <输出文件路径>");
}

// 刻意**不**按名字清理残留：设备名不唯一，批量软删会把正在使用的设备一并
// 吊销（症状是插件 deviceKey 突然失效、无限退避重连）。验证的可重复性由
// 「每次绑一台新设备」保证。

const probeUsername = "e2e-device-owner";

/**
 * 取（或建）归属账号。
 *
 * 设备必须归属某个管理员账号（绑定流程的定义如此）。优先复用库里已有的管理员；
 * 全新隔离库没有任何账号时才建一个账号——它只用于探针，不参与任何登录。
 */
async function ensureOwner(): Promise<string> {
	const [existing] = await db
		.select({ id: adminUser.id })
		.from(adminUser)
		.limit(1);
	if (existing !== undefined) return existing.id;

	const [created] = await db
		.insert(adminUser)
		.values({
			username: probeUsername,
			email: `${probeUsername}@example.invalid`,
			// 探针不登录这个账号，密码哈希只需满足非空约束
			passwordHash: "not-used-by-probe",
			adminRoleIds: [],
			isRoot: true,
			status: "active",
		})
		.returning({ id: adminUser.id });
	if (created === undefined) throw new Error("创建探针归属账号失败");
	return created.id;
}

const ownerId = await ensureOwner();

const started = await startBind({
	deviceName: "step2b-probe",
	platform: "darwin",
	dshVersion: "probe",
});
if (!(await approveBind(started.code, ownerId))) {
	throw new Error("批准设备绑定失败");
}
const claimed = await pollBind(started.code);
if (claimed.state !== "approved") {
	throw new Error(`领取设备密钥失败：${claimed.state}`);
}

logger.info({ deviceId: claimed.deviceId }, "探针设备已创建");

writeFileSync(
	outPath,
	JSON.stringify({ id: claimed.deviceId, key: claimed.deviceKey, ownerId }),
	{ encoding: "utf8", mode: 0o600 },
);

process.exit(0);
