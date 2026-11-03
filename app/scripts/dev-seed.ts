/**
 * 开发环境造数：建一台**已绑定**的设备，打印 deviceKey 供插件直接使用。
 *
 * 与 `e2e-seed.ts` 的关系：那个脚本的输出是给 e2e 脚本读的 JSON 文件，
 * 参数走环境变量、用途单一。开发场景要的是「跑完直接在屏幕上看到该填什么」，
 * 所以这里复用同一批服务函数（**同一条生产绑定路径**），只换输出形态。
 *
 * ## 为什么走绑定路径而不是直接写库
 *
 * `startBind → approveBind → pollBind` 是插件的**唯一**接入通道。直接 INSERT
 * 一台设备虽然更短，但造出来的记录可能与真实绑定的不一致（归属、密钥格式、
 * 状态），开发时验证到的就不是真实行为。
 *
 * ## 安全性
 *
 * 只用于本地开发库。设备密钥会打印到终端，不要在生产库上跑。
 */

import { eq } from "drizzle-orm";
import { db } from "../src/db/index.ts";
import { adminUser } from "../src/db/schema/index.ts";
import {
	approveBind,
	pollBind,
	startBind,
} from "../src/services/device/device-bind.server.ts";
import { logger } from "../src/shared-services/logger/index.ts";

const deviceName = process.env.DEV_DEVICE_NAME ?? "dev-machine";
const platform = process.env.DEV_DEVICE_PLATFORM ?? process.platform;

// 绑定需要「批准人」。单人部署下设备归属人就是 root 管理员。
const [root] = await db
	.select({ id: adminUser.id, username: adminUser.username })
	.from(adminUser)
	.where(eq(adminUser.isRoot, true))
	.limit(1);

if (root === undefined) {
	logger.error(
		"库里还没有 root 管理员。先启动 relay 并在浏览器完成初始化：" +
			"http://127.0.0.1:7788/admin/init",
	);
	process.exit(1);
}

const started = await startBind({ deviceName, platform });
const approved = await approveBind(started.code, root.id);
if (!approved) throw new Error("批准设备绑定失败");

const claimed = await pollBind(started.code);
if (claimed.state !== "approved") {
	throw new Error(`领取设备密钥失败：${claimed.state}`);
}

// 打印成可直接复制/粘贴的形态，减少手工拼字符串。
console.log("");
console.log("设备已绑定（走生产路径 startBind → approveBind → pollBind）");
console.log(`  deviceId   ${claimed.deviceId}`);
console.log(`  deviceKey  ${claimed.deviceKey}`);
console.log(`  归属       ${root.username}`);
console.log(`  设备名     ${deviceName} (${platform})`);
console.log("");
console.log("填入插件（设置页「Relay 中继」面板）：");
console.log("  Relay 地址  http://127.0.0.1:7788");
console.log(`  设备密钥    ${claimed.deviceKey}`);
console.log("");

// 显式关闭连接池，否则脚本不会退出（与 e2e-seed 同样的处理）。
process.exit(0);
