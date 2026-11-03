/**
 * 设备绑定端点（插件侧）：`POST /api/tunnel/bind/poll`。
 *
 * 插件申请到设备码后轮询它，直到用户在 relay 网页上批准为止；
 * 批准后本端点**原子地**消费该设备码并签发设备密钥（明文仅返回一次）。
 *
 * ## 为什么用轮询而不是让网页回调插件
 *
 * 插件在目标机上，relay 无法主动连它（目标机通常在 NAT 后，这也是本方案
 * 用出站隧道的原因）。轮询方向与隧道一致，无需额外入站能力。
 *
 * ## 状态语义
 *
 * - `pending`：还没批准，插件应继续轮询。
 * - `approved`：已签发密钥，插件应存入凭据库并停止轮询。
 * - `gone`：设备码失效（不存在／过期／已被领走），插件应重新申请。
 */

import { createFileRoute } from "@tanstack/react-router";
import { pollBind } from "#/services/device/device-bind.server";
import { logger } from "#/shared-services/logger";
import { buildBindFrpPayload } from "#/tunnel/frp-bind.server";
import { apiJson } from "#/utils/api-json";
import {
	consumeBindRateLimit,
	rateLimitedResponse,
} from "#/utils/bind-rate-limit";

/** 请求体形状。 */
interface PollBody {
	readonly code?: unknown;
}

export const Route = createFileRoute("/api/tunnel/bind/poll")({
	server: {
		handlers: {
			POST: async ({ request }) => {
				// 插件是 2 秒一次轮询（最长等 10 分钟 ≈ 300 次），因此 poll 有独立的、
				// 放得很开的配额；真正的兜底是进程级总闸门。
				const limited = consumeBindRateLimit("poll");
				if (limited !== undefined)
					return rateLimitedResponse(limited.retryAfterMs);

				let body: PollBody;
				try {
					body = (await request.json()) as PollBody;
				} catch {
					return apiJson({ error: "invalid_body" }, 400);
				}

				const code = typeof body.code === "string" ? body.code.trim() : "";
				if (code === "") return apiJson({ error: "missing_code" }, 400);

				const result = await pollBind(code);

				if (result.state === "approved") {
					logger.info(
						{ deviceId: result.deviceId, name: result.name },
						"插件领取设备密钥",
					);
					// 明文密钥只在此处返回一次；relay 只存哈希。
					//
					// 同时下发 frp 接入描述：隧道数据面换成 frp 后，插件需要的不是
					// 「一个端点」而是「一份 frpc 配置」，且其中代理名/虚拟域名必须与
					// relay 的钩子策略同源。参数缺失时不阻断绑定——插件仍可用旧隧道，
					// 但把原因一并回给面板，避免操作员对着残缺配置猜。
					const frp = buildBindFrpPayload({
						deviceId: result.deviceId,
						deviceKey: result.deviceKey,
					});
					return apiJson({
						state: "approved",
						deviceId: result.deviceId,
						deviceKey: result.deviceKey,
						name: result.name,
						frp,
					});
				}

				return apiJson({ state: result.state });
			},
			// Start 对未声明的方法会回落到渲染；显式兜成与旧端点一致的 405。
			ANY: () => apiJson({ error: "method_not_allowed" }, 405),
		},
	},
});
