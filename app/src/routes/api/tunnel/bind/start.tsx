/**
 * 设备绑定端点（插件侧）：`POST /api/tunnel/bind/start`。
 *
 * 插件在设置页点「登录并绑定」后调用它申请一个设备码。relay 返回设备码与
 * **授权页路径**，设置页把该路径打开到浏览器（用户在浏览器里登录并批准）。
 *
 * 这是公开端点（目标机没有客户端登录态），凭据就是它自己申请到的设备码：
 * 设备码短时、一次性、只存哈希，且**批准必须由已登录的客户端用户在网页上完成**，
 * 因此走这个端点无法绕过认证拿到设备密钥。
 */

import { createFileRoute } from "@tanstack/react-router";
import { startBind } from "#/services/device/device-bind.server";
import { logger } from "#/shared-services/logger";
import { apiJson } from "#/utils/api-json";
import {
	consumeBindRateLimit,
	rateLimitedResponse,
} from "#/utils/bind-rate-limit";

/** 请求体形状。 */
interface StartBody {
	readonly deviceName?: unknown;
	readonly platform?: unknown;
	readonly dshVersion?: unknown;
	/** 插件的安装标识；用于让同机重绑复用原设备（见 startBind）。 */
	readonly installationId?: unknown;
}

export const Route = createFileRoute("/api/tunnel/bind/start")({
	server: {
		handlers: {
			POST: async ({ request }) => {
				// 公开端点：先限流再解析与写库，避免被无限调用放大成写路径。
				const limited = consumeBindRateLimit("start");
				if (limited !== undefined)
					return rateLimitedResponse(limited.retryAfterMs);

				let body: StartBody;
				try {
					body = (await request.json()) as StartBody;
				} catch {
					return apiJson({ error: "invalid_body" }, 400);
				}

				const started = await startBind({
					deviceName:
						typeof body.deviceName === "string"
							? body.deviceName
							: "未命名设备",
					...(typeof body.platform === "string"
						? { platform: body.platform }
						: {}),
					...(typeof body.dshVersion === "string"
						? { dshVersion: body.dshVersion }
						: {}),
					...(typeof body.installationId === "string"
						? { installationId: body.installationId }
						: {}),
				});

				logger.info(
					{ codePrefix: started.code.slice(0, 4) },
					"插件申请设备绑定码",
				);

				return apiJson({
					code: started.code,
					verifyPath: started.verifyPath,
					expiresAt: started.expiresAt.toISOString(),
				});
			},
			// Start 对未声明的方法会回落到渲染；显式兜成与旧端点一致的 405。
			ANY: () => apiJson({ error: "method_not_allowed" }, 405),
		},
	},
});
