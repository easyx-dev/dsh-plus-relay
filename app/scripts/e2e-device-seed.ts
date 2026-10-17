/**
 * 第 2b 步验证的数据准备：造一台专用设备，输出其 id 与密钥。
 *
 * 复用 step2a 的 e2e-seed 思路（写文件而非 stdout，避免日志污染），
 * 但只做设备注册这一件事。
 *
 * 用法：tsx scripts/e2e-device-seed.ts <输出文件路径>
 */

import { writeFileSync } from "node:fs";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../src/db/index.ts";
import { tunnelDevice } from "../src/db/schema/index.ts";
import { enrollDevice, issueEnrollCode } from "../src/services/tunnel/tunnel-device.server.ts";
import { logger } from "../src/shared-services/logger/index.ts";

const outPath = process.argv[2];
if (outPath === undefined || outPath === "") {
	throw new Error("用法：tsx scripts/e2e-device-seed.ts <输出文件路径>");
}

/** 专用 authority，与其它验证互不干扰。 */
const publicHost = process.env.E2E_DEVICE_HOST ?? "step2b.example";

// 清掉本验证上次留下的设备：publicHost 有「未删除唯一」约束，
// 残留会让本次注册失败，使验证不可重复。
await db
	.update(tunnelDevice)
	.set({ deletedAt: new Date(), status: "revoked" })
	.where(and(eq(tunnelDevice.publicHost, publicHost), isNull(tunnelDevice.deletedAt)));

const issued = await issueEnrollCode({ expectedName: "step2b-probe", publicHost, ttlMinutes: 5 });
const device = await enrollDevice({ code: issued.code, platform: "darwin", dshVersion: "probe" });
if (device === undefined) throw new Error("设备注册失败");

logger.info({ deviceId: device.deviceId, publicHost }, "step2b 探针设备已创建");

writeFileSync(
	outPath,
	JSON.stringify({ id: device.deviceId, key: device.deviceKey, publicHost }),
	{ encoding: "utf8", mode: 0o600 },
);

process.exit(0);
