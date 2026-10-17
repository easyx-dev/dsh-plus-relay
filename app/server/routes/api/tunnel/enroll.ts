/**
 * 设备注册端点：`POST /api/tunnel/enroll`。
 *
 * 插件启动时用一次性注册码换取长期设备密钥（第 ① 层）。
 * 明文密钥只在此响应里返回一次，relay 只存哈希。
 *
 * ## 为什么这是公开端点
 *
 * 它的凭据就是注册码本身——操作者在管理界面生成、写到目标机配置里。
 * 因此这里**不做**管理端认证（目标机没有管理端 Cookie），但：
 *
 *   - 注册码一次性 + 短时有效，泄漏窗口极小
 *   - 失败一律返回同一个 401，不区分「不存在/已用/过期」以免成为探测器
 *   - 记录来源 IP 与结果，便于审计
 */

import { defineHandler } from "nitro";
import { getRequestHeader, getRequestIP, readBody } from "h3";
import { enrollDevice } from "#/services/tunnel/tunnel-device.server";
import { logger } from "#/shared-services/logger";

/** 请求体形状。 */
interface EnrollBody {
	readonly code?: unknown;
	readonly deviceName?: unknown;
	readonly platform?: unknown;
	readonly dshVersion?: unknown;
}

/** 统一的拒绝响应：不透露具体失败原因。 */
function unauthorized(): Response {
	return new Response(JSON.stringify({ error: "invalid_enroll_code" }), {
		status: 401,
		headers: { "content-type": "application/json; charset=utf-8" },
	});
}

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
	});
}

export default defineHandler(async (event) => {
	const ip = getRequestIP(event, { xForwardedFor: true }) ?? "unknown";

	if (event.req.method !== "POST") {
		return json({ error: "method_not_allowed" }, 405);
	}

	let body: EnrollBody;
	try {
		body = (await readBody(event)) as EnrollBody;
	} catch {
		return json({ error: "invalid_body" }, 400);
	}

	const code = typeof body.code === "string" ? body.code.trim() : "";
	if (code === "") return json({ error: "missing_code" }, 400);

	const enrolled = await enrollDevice({
		code,
		...(typeof body.deviceName === "string" ? { deviceName: body.deviceName } : {}),
		...(typeof body.platform === "string" ? { platform: body.platform } : {}),
		...(typeof body.dshVersion === "string" ? { dshVersion: body.dshVersion } : {}),
	});

	if (enrolled === undefined) {
		logger.warn({ ip, ua: getRequestHeader(event, "user-agent") }, "设备注册被拒");
		return unauthorized();
	}

	logger.info(
		{ ip, deviceId: enrolled.deviceId, name: enrolled.name, publicHost: enrolled.publicHost },
		"设备注册成功",
	);

	// 明文密钥只在此处返回一次；relay 无法再次还原它。
	return json({
		deviceId: enrolled.deviceId,
		deviceKey: enrolled.deviceKey,
		publicHost: enrolled.publicHost,
		name: enrolled.name,
	});
});
