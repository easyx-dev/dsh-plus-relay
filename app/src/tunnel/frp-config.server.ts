/**
 * frp 接入描述的生成与下发。
 *
 * ## 它解决什么
 *
 * 隧道数据面换成 frp 后，目标机不再拨自定义协议，而是需要一份 frpc 配置。
 * 这份配置（serverAddr / 代理名 / 虚拟域名 / token）必须与 relay 侧策略
 * （钩子里的命名空间校验）严格一致，否则 frpc 连上也会被 NewProxy 拒绝。
 *
 * 因此配置由 relay 生成、随绑定下发，而不是让插件自己拼——单一事实来源。
 *
 * ## 什么不进配置
 *
 * launch token 不进来。它等价于目标机控制权；凭据由目标机侧持有后，
 * 它没有理由离开本机（见 docs/08 section 7）。
 */

import { frpInternalDomain, frpProxyName } from "#/tunnel/frp-hooks.server";

/** 一份 frpc 配置（字段名对齐 frp 的 TOML，便于直接序列化）。 */
export interface FrpcConfig {
	/** frps 接入地址（对外唯一域名）。 */
	readonly serverAddr: string;
	/** 接入端口（默认 443，复用边缘反代的固定路径）。 */
	readonly serverPort: number;
	/** 承载协议：websocket 才能复用 443。 */
	readonly transportProtocol: "websocket";
	/** frpc 接入 frps 的共享凭据。 */
	readonly authToken: string;
	/** 设备主键（frps 钩子据此判定身份）。 */
	readonly deviceId: string;
	/** 设备密钥明文（frps 钩子用它校验）。 */
	readonly deviceKey: string;
	/** 代理名，恒为 d-<deviceId>。 */
	readonly proxyName: string;
	/** 容器内虚拟域名，恒为 <deviceId>.relay-internal。 */
	readonly internalDomain: string;
	/** 浏览器最终看到的 authority，frpc 用它改写 Host。 */
	readonly publicHost: string;
	/** 本机 DSH 监听端口，或待插件替换的占位符。 */
	readonly localPort: number | typeof FRP_PORT_PLACEHOLDER;
}

/**
 * DSH 端口占位符。
 *
 * 绑定时 relay 还不知道目标机的监听端口（只有插件知道），因此先写成这个标记，
 * 由插件写入磁盘前替换。不用 0 当占位：0 会被 frpc 当作「连本机 0 端口」，
 * 报出的错误与真实原因无关，反而更难查。
 */
export const FRP_PORT_PLACEHOLDER = "__DSH_PORT__";
/**
 * 读出生成配置所需的环境参数。
 *
 * 参数缺失时返回 undefined 并**给出原因**：绑定时一并回给插件，让操作员看到
 * 「为什么拿不到 frp 配置」，而不是拿到一份残缺配置后在 frpc 日志里猜。
 *
 * @returns 参数集合，或带原因的失败。
 */
export function readFrpEnv():
	| {
			readonly ok: true;
			readonly publicHost: string;
			readonly publicPort: number;
			readonly serverAddr: string;
			readonly serverPort: number;
			readonly authToken: string;
	  }
	| { readonly ok: false; readonly reason: string } {
	const publicHost = process.env.RELAY_PUBLIC_HOST ?? "";
	const authToken = process.env.FRP_AUTH_TOKEN ?? "";
	if (publicHost === "")
		return { ok: false, reason: "relay 未配置 RELAY_PUBLIC_HOST" };
	if (authToken === "")
		return { ok: false, reason: "relay 未配置 FRP_AUTH_TOKEN" };
	const rawPort = process.env.RELAY_PUBLIC_PORT ?? "443";
	const publicPort = Number(rawPort);
	if (!Number.isInteger(publicPort) || publicPort <= 0 || publicPort > 65535)
		return { ok: false, reason: `RELAY_PUBLIC_PORT 非法：${rawPort}` };

	// frpc 要连的是 **frps 的接入端口**，它与「浏览器访问 relay 的地址」在生产里
	// 恰好重合（反代把 /~!frp 转到 frps:7443），但不是同一个概念：
	//
	//   - 生产：publicHost:publicPort = relay.example.com:443
	//           frpc 连 443，反代按路径/BWS 转到 frps —— 两者重合，默认复用
	//   - 开发：relay 在 7788（Vite），frps 在 7443 —— **不重合**，必须显式指定
	//
	// 不区分的话，开发环境下发的配置会让 frpc 去连 relay 的 HTTP 端口，
	// 报错是「websocket dialing failed」，与真正原因无关。
	const serverAddr = process.env.FRP_SERVER_ADDR ?? publicHost;
	const rawServerPort = process.env.FRP_SERVER_PORT ?? String(publicPort);
	const serverPort = Number(rawServerPort);
	if (!Number.isInteger(serverPort) || serverPort <= 0 || serverPort > 65535)
		return { ok: false, reason: `FRP_SERVER_PORT 非法：${rawServerPort}` };

	return {
		ok: true,
		publicHost,
		publicPort,
		serverAddr,
		serverPort,
		authToken,
	};
}
/**
 * 为一次设备绑定生成 frpc 配置。
 *
 * 配置里的每个「形状」都必须与 frp-hooks 的判定一致：代理名、虚拟域名、
 * 代理类型。两者不一致时 frpc 能连上但 NewProxy 会被拒，症状是「隧道显示
 * 在线、页面却 404」——所以这里直接复用同一组构造函数，不重复写一遍规则。
 *
 * @param input - 设备身份与本机端口。
 * @param env - readFrpEnv 的结果。
 * @returns frpc 配置。
 */
export function buildFrpcConfig(
	input: {
		readonly deviceId: string;
		readonly deviceKey: string;
		readonly localPort: number | typeof FRP_PORT_PLACEHOLDER;
	},
	env: {
		readonly publicHost: string;
		readonly publicPort: number;
		readonly serverAddr: string;
		readonly serverPort: number;
		readonly authToken: string;
	},
): FrpcConfig {
	return {
		// 连 frps 用接入地址（serverAddr/Port），改写 Host 用浏览器看到的地址（publicHost）。
		// 生产里两者同名，开发里前者是 127.0.0.1:7443、后者是 127.0.0.1:7788。
		serverAddr: env.serverAddr,
		serverPort: env.serverPort,
		transportProtocol: "websocket",
		authToken: env.authToken,
		deviceId: input.deviceId,
		deviceKey: input.deviceKey,
		proxyName: frpProxyName(input.deviceId),
		internalDomain: frpInternalDomain(input.deviceId),
		publicHost: env.publicHost,
		localPort: input.localPort,
	};
}

/**
 * 把配置序列化成 frpc.toml 的文本。
 *
 * 手写而非引 JSON：frpc 只吃 TOML，而这份文本会落在目标机磁盘上、操作员可能
 * 直接读它排查问题，所以保持可读（每项一行、带注释）。
 *
 * **注意**：这里会写入 deviceKey 明文。该文件应放在仅本用户可读的目录，
 * 由插件在写入时设 0600（见 frpc-supervisor）。
 *
 * @param config - 已生成的配置。
 * @returns TOML 文本。
 */
export function toFrpcToml(config: FrpcConfig): string {
	return [
		"# 由 relay 生成，勿手工修改：下次绑定会覆盖本文件。",
		`serverAddr = "${config.serverAddr}"`,
		`serverPort = ${String(config.serverPort)}`,
		"",
		"# 复用 443 的固定路径（边缘反代只放行 /~!frp 的 WS 升级）。",
		`transport.protocol = "${config.transportProtocol}"`,
		"",
		"# ★ 必须关掉 TCP 多路复用，否则应用层心跳被禁用。",
		"#",
		"# frp 的 transport.tcpMux 默认是 true，此时它认为「多路复用自带传输层心跳、",
		"# 应用层心跳不必要」，于是把 heartbeatInterval / heartbeatTimeout 都设为 -1。",
		"# 后果是 frpc 永远不发 msg.Ping —— 而 relay 的在线状态正是靠 Ping 钩子维持的，",
		"# 于是设备在 90 秒新鲜度窗口后一律判为离线，页面 503、右下角一直「重新连接中」。",
		"#",
		"# 实测（frp v0.71.1）：两端都关 tcpMux 后，Ping 钩子恢复为每 30 秒一次；",
		"# 只关一端会在 TLS/多路复用协商阶段直接 EOF。**frps 侧也必须一起关**",
		"# （见部署仓库的 frps.toml / frps/dev.toml）。",
		"transport.tcpMux = false",
		"",
		"transport.tls.enable = true",
		// ⚠️ 不要写 `useSystemCa`：该字段在 frpc v0.71.1 **不存在**，写进去会让 frpc
		// 启动即退出（`json: unknown field "useSystemCa"`），且错误发生在目标机侧、
		// 只表现为「隧道一直连不上」。实测 v0.71.1 支持的是 trustedCaFile / certFile /
		// keyFile / serverName / enable（同类坑还有 frps 的 `metricsServer`）。
		// 目标机的 CA 由 frpc 自身的 trustedCaFile 指定（浏览器信任链与它无关）。
		// TLS 校验的是 **frps 证书的 CN**，所以跟 serverAddr 走，不是 publicHost。
		`transport.tls.serverName = "${config.serverAddr}"`,
		"",
		"# relay 短暂不可用时不退出进程，恢复后自动重连。",
		"loginFailExit = false",
		`auth.token = "${config.authToken}"`,
		"",
		"# frps 钩子据此判定设备身份（身份校验仍在 relay 侧）。",
		`metadatas.deviceId = "${config.deviceId}"`,
		`metadatas.deviceKey = "${config.deviceKey}"`,
		"",
		"[[proxies]]",
		`name = "${config.proxyName}"`,
		'type = "http"',
		'localIP = "127.0.0.1"',
		`localPort = ${String(config.localPort)}`,
		`customDomains = ["${config.internalDomain}"]`,
		"# 容器内路由键改回浏览器看到的 authority（DSH 的 cookie 绑定它）。",
		`hostHeaderRewrite = "${config.publicHost}"`,
		"",
	].join("\n");
}
