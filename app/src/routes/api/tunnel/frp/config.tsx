/**
 * frp 配置端点（插件侧）：`POST /api/tunnel/frp/config`。
 *
 * ## 为什么按需取配置而不是「绑定时一次下发」
 *
 * 绑定只发生一次，而 frpc 配置需要被反复重建：设备停用后重新启用、代理名
 * 规则变化、目标机换了监听端口。每次都走一遍绑定显然不现实。这里用**设备
 * 密钥**做凭据，语义上就是「这台机器是谁」，而 relay 本来只存密钥的哈希。
 *
 * ## 不下发什么
 *
 * 不下发 launch token，也不下发任何 DSH 凭据——凭据由目标机侧持有。
 */

import { createFileRoute } from "@tanstack/react-router";
import { verifyDeviceKey } from "#/services/device/device.server";
import { logger } from "#/shared-services/logger";
import {
	buildFrpcConfig,
	readFrpEnv,
	toFrpcToml,
} from "#/tunnel/frp-config.server";
import { apiJson } from "#/utils/api-json";
import {
	consumeBindRateLimit,
	rateLimitedResponse,
} from "#/utils/bind-rate-limit";

/** 请求体形状。 */
interface ConfigBody {
	readonly deviceKey?: unknown;
}

export const Route = createFileRoute("/api/tunnel/frp/config")({
	server: {
		handlers: {
			POST: async ({ request }) => {
				const limited = consumeBindRateLimit("poll");
				if (limited !== undefined)
					return rateLimitedResponse(limited.retryAfterMs);

				let body: ConfigBody;
				try {
					body = (await request.json()) as ConfigBody;
				} catch {
					return apiJson({ error: "invalid_body" }, 400);
				}

				const deviceKey =
					typeof body.deviceKey === "string" ? body.deviceKey : "";
				if (deviceKey === "")
					return apiJson({ error: "missing_device_key" }, 400);

				const device = await verifyDeviceKey(deviceKey);
				if (device === undefined) {
					logger.warn("frp 配置请求被拒：设备密钥无效或已停用");
					return apiJson({ error: "unauthorized" }, 401);
				}

				const env = readFrpEnv();
				if (!env.ok) {
					logger.warn({ reason: env.reason }, "frp 配置请求无法满足");
					return apiJson({ error: "frp_unavailable", reason: env.reason }, 503);
				}

				// 端口由插件填入：relay 不知道目标机监听什么。
				const config = buildFrpcConfig(
					{ deviceId: device.id, deviceKey, localPort: 0 },
					env,
				);
				const text = toFrpcToml(config).replace(
					"localPort = 0",
					"localPort = __DSH_PORT__",
				);

				logger.info({ deviceId: device.id }, "下发 frp 配置");
				return apiJson({ config: text, serverAddr: env.publicHost });
			},
			ANY: () => apiJson({ error: "method_not_allowed" }, 405),
		},
	},
});
