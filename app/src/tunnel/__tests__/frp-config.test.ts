/**
 * frp 接入描述的单测：与钩子策略的一致性、TOML 形状、环境参数校验。
 *
 * 这里最要紧的一条是「生成端与校验端必须同源」：配置里的代理名/虚拟域名若与
 * frp-hooks 的判定不一致，frpc 能连上但 NewProxy 被拒，症状是「在线却 404」。
 */
import { describe, expect, it } from "vitest";
import { buildFrpcConfig, readFrpEnv, toFrpcToml } from "../frp-config.server";
import { frpInternalDomain, frpProxyName } from "../frp-hooks.server";

// 生产形态：frpc 经 443 接入（反代按 /~!frp 转到 frps），
// 因此 serverAddr/Port 与 publicHost/Port 重合。
const env = {
	publicHost: "relay.example.com",
	publicPort: 443,
	serverAddr: "relay.example.com",
	serverPort: 443,
	authToken: "shared-token",
};

const input = {
	deviceId: "dev-1",
	deviceKey: "device-secret",
	localPort: 3001,
};

describe("buildFrpcConfig", () => {
	it("代理名与虚拟域名和钩子校验使用同一组构造函数", () => {
		const config = buildFrpcConfig(input, env);
		expect(config.proxyName).toBe(frpProxyName("dev-1"));
		expect(config.internalDomain).toBe(frpInternalDomain("dev-1"));
	});

	it("承载协议固定为 websocket（复用 443）", () => {
		expect(buildFrpcConfig(input, env).transportProtocol).toBe("websocket");
	});

	it("publicHost 用于 Host 改写，指向浏览器看到的 authority", () => {
		const config = buildFrpcConfig(input, env);
		expect(config.publicHost).toBe("relay.example.com");
	});

	it("开发形态：接入地址可与对外地址不同", () => {
		// 本地开发时 relay 在 7788（Vite），frps 在 7443。
		// 若两者混用，frpc 会去连 relay 的 HTTP 端口，报错与真实原因无关。
		const dev = {
			publicHost: "127.0.0.1",
			publicPort: 7788,
			serverAddr: "127.0.0.1",
			serverPort: 7443,
			authToken: "dev-token",
		};
		const config = buildFrpcConfig(input, dev);
		expect(config.serverAddr).toBe("127.0.0.1");
		expect(config.serverPort).toBe(7443);
		expect(config.publicHost).toBe("127.0.0.1");

		const text = toFrpcToml(config);
		expect(text).toContain("serverPort = 7443");
		// 不能把 7788 当接入端口下发
		expect(text).not.toContain("serverPort = 7788");
	});
});

describe("toFrpcToml", () => {
	const text = toFrpcToml(buildFrpcConfig(input, env));

	it("包含 frpc 必需字段", () => {
		for (const line of [
			'serverAddr = "relay.example.com"',
			"serverPort = 443",
			'transport.protocol = "websocket"',
			"loginFailExit = false",
			'type = "http"',
			"localPort = 3001",
		]) {
			expect(text).toContain(line);
		}
	});

	it("写入设备身份 metadatas（钩子据此判定）", () => {
		expect(text).toContain('metadatas.deviceId = "dev-1"');
		expect(text).toContain('metadatas.deviceKey = "device-secret"');
	});

	it("关掉 tcpMux —— 否则应用层心跳被禁用，relay 永远收不到 Ping", () => {
		// frp 的 tcpMux 默认 true，此时它把 heartbeatTimeout 设为 -1，
		// frpc 不再发 msg.Ping。relay 的在线状态正是靠 Ping 钩子维持的，
		// 一旦缺失，设备在 90 秒新鲜度窗口后一律判为离线（页面 503）。
		expect(text).toContain("transport.tcpMux = false");
	});

	it("不含 v0.71.1 不存在的字段", () => {
		// 这类字段会让 frpc 启动即退出（json: unknown field），
		// 且症状只表现为「隧道一直连不上」，极难归因。
		for (const bad of ["useSystemCa", "metricsServer"]) {
			expect(text).not.toContain(bad);
		}
	});

	it("Host 改写指向公网域名而非容器内虚拟域名", () => {
		expect(text).toContain('hostHeaderRewrite = "relay.example.com"');
		expect(text).toContain('customDomains = ["dev-1.relay-internal"]');
	});

	it("不包含 launch token（凭据不出本机）", () => {
		expect(text.toLowerCase()).not.toContain("launchtoken");
	});
});

describe("readFrpEnv", () => {
	const KEYS = [
		"RELAY_PUBLIC_HOST",
		"RELAY_PUBLIC_PORT",
		"FRP_AUTH_TOKEN",
	] as const;
	const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

	function restore(): void {
		for (const k of KEYS) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	}

	it("缺少 RELAY_PUBLIC_HOST 时给出原因", () => {
		delete process.env.RELAY_PUBLIC_HOST;
		process.env.FRP_AUTH_TOKEN = "t";
		const result = readFrpEnv();
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("RELAY_PUBLIC_HOST");
		restore();
	});

	it("缺少 FRP_AUTH_TOKEN 时给出原因", () => {
		process.env.RELAY_PUBLIC_HOST = "relay.example.com";
		delete process.env.FRP_AUTH_TOKEN;
		const result = readFrpEnv();
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("FRP_AUTH_TOKEN");
		restore();
	});

	it("端口非法时拒绝", () => {
		process.env.RELAY_PUBLIC_HOST = "relay.example.com";
		process.env.FRP_AUTH_TOKEN = "t";
		process.env.RELAY_PUBLIC_PORT = "not-a-port";
		const result = readFrpEnv();
		expect(result.ok).toBe(false);
		restore();
	});

	it("参数齐备时返回端口默认 443，且接入地址默认复用对外地址", () => {
		process.env.RELAY_PUBLIC_HOST = "relay.example.com";
		process.env.FRP_AUTH_TOKEN = "t";
		delete process.env.RELAY_PUBLIC_PORT;
		delete process.env.FRP_SERVER_ADDR;
		delete process.env.FRP_SERVER_PORT;
		const result = readFrpEnv();
		expect(result).toEqual({
			ok: true,
			publicHost: "relay.example.com",
			publicPort: 443,
			// 生产形态下两者重合：frpc 经 443 接入，反代按路径转到 frps
			serverAddr: "relay.example.com",
			serverPort: 443,
			authToken: "t",
		});
		restore();
	});

	it("FRP_SERVER_ADDR/PORT 可独立于对外地址（开发形态）", () => {
		process.env.RELAY_PUBLIC_HOST = "127.0.0.1";
		process.env.RELAY_PUBLIC_PORT = "7788";
		process.env.FRP_SERVER_ADDR = "127.0.0.1";
		process.env.FRP_SERVER_PORT = "7443";
		process.env.FRP_AUTH_TOKEN = "t";
		const result = readFrpEnv();
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.publicPort).toBe(7788);
			expect(result.serverPort).toBe(7443);
		}
		restore();
		delete process.env.FRP_SERVER_ADDR;
		delete process.env.FRP_SERVER_PORT;
	});
});
