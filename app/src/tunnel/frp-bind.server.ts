/**
 * 绑定响应里的 frp 接入描述：把「配置生成」与「参数缺失」收敛成一个函数。
 *
 * ## 为什么不在这里抛错
 *
 * frp 参数缺失（未配 RELAY_PUBLIC_HOST 等）意味着这份部署还没启用 frp 数据面。
 * 此时绑定本身仍然成功——设备、密钥、归属都是有效数据，插件可以继续用旧隧道。
 * 因此这里返回「带原因的空描述」而不是让绑定失败，避免把一次部署配置疏漏
 * 放大成「设备绑不上」。
 */

import { logger } from "#/shared-services/logger";
import {
	buildFrpcConfig,
	FRP_PORT_PLACEHOLDER,
	readFrpEnv,
	toFrpcToml,
} from "./frp-config.server.js";

/** 绑定响应里的 frp 段。 */
export type BindFrpPayload =
	| {
			readonly available: true;
			/** 可直接写入磁盘的 frpc.toml 文本（端口仍是占位符）。 */
			readonly config: string;
			/** 接入地址（面板展示用）。 */
			readonly serverAddr: string;
			/** 代理名（排障用）。 */
			readonly proxyName: string;
			/** 插件写入磁盘前需要替换的端口占位符。 */
			readonly portPlaceholder: string;
	  }
	| { readonly available: false; readonly reason: string };

/**
 * 生成绑定响应里的 frp 描述。
 *
 * @param input - 已签发的设备身份。
 * @returns frp 描述（可用或带原因不可用）。
 */
export function buildBindFrpPayload(input: {
	readonly deviceId: string;
	readonly deviceKey: string;
}): BindFrpPayload {
	const env = readFrpEnv();
	if (!env.ok) {
		logger.warn({ reason: env.reason }, "绑定未附带 frp 配置");
		return { available: false, reason: env.reason };
	}

	const config = buildFrpcConfig(
		{
			deviceId: input.deviceId,
			deviceKey: input.deviceKey,
			// 端口由插件写入前替换：绑定时 relay 还不知道目标机监听什么。
			localPort: FRP_PORT_PLACEHOLDER,
		},
		env,
	);
	return {
		available: true,
		config: toFrpcToml(config),
		serverAddr: env.publicHost,
		proxyName: config.proxyName,
		portPlaceholder: FRP_PORT_PLACEHOLDER,
	};
}
