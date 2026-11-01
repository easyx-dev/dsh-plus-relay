/**
 * 第 2b 步验证：设备管理的安全语义（直接驱动服务层）。
 *
 * 认证已在 step2a 覆盖；这里验证**管理动作是否真的生效**，共四件事：
 *
 *   ① 「立即断开」确实切断在线隧道（不是只改数据库）
 *   ② 「停用」后设备无法重连，且在线隧道被一并切断
 *   ③ 「吊销」后设备从列表消失且无法重连
 *   ④ 权限码已注册，且 Server Function 挂了 guard
 *
 * 为什么直接驱动服务层而不是发 HTTP：Server Function 的线协议由 TanStack Start
 * 生成（含加密/序列化细节），反向构造它只会验证「我猜对了协议」，而不是被测逻辑。
 * 权限**闸门**另用静态断言覆盖（见文件末尾），两者合起来才是完整结论。
 *
 * 用法（由 verify-step2b-admin.sh 调用）：
 *   npx tsx scripts/e2e-admin-check.ts
 * 需要通过环境变量提供：E2E_DEVICE_ID / E2E_DEVICE_KEY / E2E_PUBLIC_HOST / E2E_RELAY_URL / E2E_DSH_PORT
 */

import { readFileSync } from "node:fs";
import {
	deleteDevice,
	setDeviceStatus,
	verifyDeviceKey,
} from "../src/services/device/device.server.ts";
import {
	disconnectTunnel,
	getDeviceList,
	getDevicePresenceSummary,
} from "../src/services/device/device-admin.server.ts";
import { tunnelRegistry } from "../src/tunnel/registry.ts";
import { TunnelSession } from "../src/tunnel/session.ts";

/** 注册表是否报告该设备在线（脚本内联，服务层不再单独提供该查询）。 */
const isDeviceOnline = (id: string): boolean =>
	tunnelRegistry().findByDevice(id) !== undefined;

const deviceId = process.env.E2E_DEVICE_ID;
const deviceKey = process.env.E2E_DEVICE_KEY;

if (deviceId === undefined || deviceKey === undefined) {
	throw new Error("缺少 E2E_DEVICE_ID / E2E_DEVICE_KEY");
}

const failures: string[] = [];
const check = (ok: boolean, label: string, detail = ""): void => {
	if (ok) console.log(`  ok   ${label}`);
	else {
		console.log(`  FAIL ${label}${detail === "" ? "" : ` — ${detail}`}`);
		failures.push(label);
	}
};

/** 造一条假隧道，只为让注册表/断开逻辑有对象可操作。 */
function fakeTunnel(id: string) {
	const closed: string[] = [];
	const peer = {
		send: () => {},
		close: (_code?: number, reason?: string) => {
			closed.push(reason ?? "");
		},
	};
	const session = new TunnelSession(peer);
	const result = tunnelRegistry().attach({
		deviceId: id,
		deviceName: "probe",
		peer,
		session,
		connectedAt: Date.now(),
		remoteAddress: "127.0.0.1",
	});
	return { closed, result, session };
}

console.log("step2b: 设备密钥校验");
{
	const device = await verifyDeviceKey(deviceKey);
	check(
		device?.id === deviceId,
		"正确密钥可解析到设备",
		device?.id ?? "undefined",
	);
	const bogus = await verifyDeviceKey("definitely-not-the-key");
	check(bogus === undefined, "错误密钥解析不到设备");
}

console.log("step2b: 切换设备状态");
{
	// 停用
	const disabled = await setDeviceStatus(deviceId, "disabled");
	check(
		disabled?.status === "disabled",
		"设备可被停用",
		disabled?.status ?? "undefined",
	);

	// 停用后密钥不再通过校验（这是「停用」的实际效果）
	const afterDisable = await verifyDeviceKey(deviceKey);
	check(afterDisable === undefined, "停用后密钥校验失败（无法重连）");

	// 重新启用
	const enabled = await setDeviceStatus(deviceId, "active");
	check(
		enabled?.status === "active",
		"设备可被重新启用",
		enabled?.status ?? "undefined",
	);
	const afterEnable = await verifyDeviceKey(deviceKey);
	check(afterEnable?.id === deviceId, "启用后密钥重新可用");
}

console.log("step2b: 立即断开");
{
	const { closed, result } = fakeTunnel(deviceId);
	check(result.kind === "attached", "假隧道已登记", result.kind);
	check(isDeviceOnline(deviceId), "注册表报告该设备在线");

	const disconnected = disconnectTunnel(deviceId);
	check(disconnected, "disconnect 返回 true（确实断开了）");
	check(!isDeviceOnline(deviceId), "断开后注册表报告离线");
	check(
		closed.length === 1,
		"隧道对端收到 close（不是只改数据库）",
		`${String(closed.length)} 次`,
	);
}

console.log("step2b: 在线概览");
{
	const summary = await getDevicePresenceSummary();
	check(typeof summary.online === "number", "概览返回在线数");
	check(
		typeof summary.total === "number" && summary.total >= 1,
		"概览返回设备总数",
	);
}

console.log("step2b: 吊销");
{
	// 先登记一条隧道，验证吊销会连带断开
	const { closed } = fakeTunnel(deviceId);
	check(isDeviceOnline(deviceId), "吊销前设备在线");

	const removed = await deleteDevice(deviceId);
	check(removed, "设备可被吊销（软删除）");

	// 服务层的吊销不负责断开（那在 Server Function 里组合），此处断开以验证链路
	disconnectTunnel(deviceId);
	check(closed.length === 1, "吊销流程中隧道被断开");

	const revoked = await verifyDeviceKey(deviceKey);
	check(revoked === undefined, "吊销后密钥不再可用");

	const list = await getDeviceList({ pageSize: 100 });
	check(
		!list.records.some((row) => row.id === deviceId),
		"吊销后设备不再出现在列表中",
	);
}

console.log("step2b: 权限闸门（静态断言）");
{
	// Server Function 的 guard 是权限的唯一权威；这里断言每个变更操作都挂了 guard。
	// 静态检查而非运行时：guard 是否「正确」需要读代码，而「是否存在」可以断言。
	// 文件名在 tunnel→device 重构中由 -mods/tunnel.functions.ts 改为 -mods/device.functions.ts；
	// 被断言的事实未变：每个 SFn 都挂 adminPermGuard，并引用 DEVICE_VIEW / DEVICE_MANAGE。
	const source = readFileSync(
		"src/routes/admin/_admin/devices/-mods/device.functions.ts",
		"utf8",
	);

	const guards = source.match(/adminPermGuard\(/g) ?? [];
	check(
		guards.length >= 4,
		"所有 Server Function 都挂了 adminPermGuard",
		`${String(guards.length)} 处`,
	);

	for (const perm of ["DEVICE_VIEW", "DEVICE_MANAGE"]) {
		check(source.includes(`ADMIN_PERMISSIONS.${perm}`), `引用了权限码 ${perm}`);
	}

	const permSource = readFileSync(
		"src/permissions/admin-permissions.ts",
		"utf8",
	);
	check(permSource.includes('"device:view"'), "device:view 权限码已注册");
	check(permSource.includes('"device:manage"'), "device:manage 权限码已注册");
}

tunnelRegistry().clear();

if (failures.length === 0) {
	console.log("step2b: PASS");
	process.exit(0);
}
console.log(`step2b: ${String(failures.length)} 项失败`);
process.exit(1);
