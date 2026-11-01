/**
 * 隧道接入端点：`/tunnel`（插件出站连接到这里）。
 *
 * ## 认证（第 ② 层）
 *
 * 凭据有两种载体，两种都接受（见插件仓 dsh-plus-plugin/docs/02-验证记录.md V9）：
 *
 *   1. `Authorization: Bearer <deviceKey>` —— 首选，语义正确
 *   2. `Sec-WebSocket-Protocol: dsh-tunnel.v1, auth.<base64url(deviceKey)>`
 *      —— 兜底：Node 全局 `WebSocket` 的 `headers` 选项是 undici 扩展而非标准，
 *      万一失效时插件可退到这里
 *
 * 认证失败必须 `throw new Response(401)`：Nitro 的 `upgrade` 钩子只在抛
 * Response 时才拒绝升级（文档原话 "Throw a Response to reject the upgrade"），
 * 靠 `open` 之后再关会让插件看到一次「连上了又断」的假成功，进而掩盖真实原因。
 *
 * ## 为什么是独立的路由文件
 *
 * Nitro 的 WebSocket 就是文件路由：这个文件对应 `/tunnel`，升级请求进入
 * `upgrade` 钩子，普通 HTTP 请求由该路由的 http 回退（默认 426）处理。
 * 全局中间件不参与分发——那是早期「hooks 必须由某个中间件返回」时代的做法。
 *
 * ## 握手方向
 *
 * 插件在连接建立后先发 `hello`，relay 回 `welcome` 决定 framing。
 * relay 不主动发起协商：插件才是「要接入」的一方，把方向固定成单向可以少一种状态。
 */

import type { Peer } from "crossws";
import { defineWebSocketHandler } from "nitro";
import {
	markDeviceSeen,
	verifyDeviceKey,
} from "#/services/device/device.server";
import { logger } from "#/shared-services/logger";
import { forgetDevice, rememberToken } from "#/tunnel/dsh-session.server";
import {
	deviceKeyFromSubprotocols,
	TUNNEL_SUBPROTOCOL,
} from "#/tunnel/protocol";
import { type LiveTunnel, tunnelRegistry } from "#/tunnel/registry";
import { TunnelSession } from "#/tunnel/session";

/** `peer.context` 上携带的字段（在 `upgrade` 里写入）。 */
interface TunnelPeerContext extends Record<string, unknown> {
	deviceId: string;
	deviceName: string;
	session?: TunnelSession;
	/**
	 * 本连接登记到注册表的那条隧道。
	 *
	 * close/error 注销时必须用它做身份校验：同一设备重连时，旧连接的 close
	 * 发生在新连接 attach 之后，不校验就会把新连接删掉。
	 */
	tunnel?: LiveTunnel;
}

/**
 * 从握手请求取出设备密钥，两种载体都尝试。
 *
 * @param request - 升级请求。
 * @returns 密钥明文，或 undefined。
 */
function extractDeviceKey(request: Request): string | undefined {
	const header = request.headers.get("authorization");
	if (header !== null) {
		const match = /^Bearer\s+(.+)$/iu.exec(header.trim());
		if (match?.[1] !== undefined && match[1] !== "") return match[1];
	}

	const protocolHeader = request.headers.get("sec-websocket-protocol");
	if (protocolHeader !== null) {
		const tokens = protocolHeader
			.split(",")
			.map((token) => token.trim())
			.filter((token) => token !== "");
		const fromProtocol = deviceKeyFromSubprotocols(tokens);
		if (fromProtocol !== undefined) return fromProtocol;
	}

	return undefined;
}

/**
 * 把 CrossWS 的 `Peer` 收窄成会话需要的两个方法。
 *
 * @param peer - CrossWS peer。
 * @returns 收发接口。
 */
function toWebSocketPeer(peer: Peer): {
	send(data: string | Uint8Array): void;
	close(code?: number, reason?: string): void;
} {
	return {
		send(data) {
			peer.send(data);
		},
		close(code, reason) {
			peer.close(code, reason);
		},
	};
}

export default defineWebSocketHandler({
	/** 握手阶段：认证。此处只读请求，不产生副作用。 */
	async upgrade(request) {
		const deviceKey = extractDeviceKey(request);
		if (deviceKey === undefined) {
			logger.warn("隧道接入被拒：缺少设备凭据");
			throw new Response("missing device credential", { status: 401 });
		}

		const device = await verifyDeviceKey(deviceKey);
		if (device === undefined) {
			logger.warn("隧道接入被拒：设备凭据无效或已停用");
			throw new Response("unauthorized", { status: 401 });
		}

		return {
			// 只回选版本 token，不回显凭据 token（凭据不应出现在响应里）。
			protocol: TUNNEL_SUBPROTOCOL,
			context: {
				deviceId: device.id,
				deviceName: device.name,
			},
		};
	},

	/** 连接建立：登记会话与在线隧道。 */
	open(peer) {
		const context = peer.context as TunnelPeerContext;
		const remoteAddress = peer.remoteAddress;

		const wsPeer = toWebSocketPeer(peer);
		const session = new TunnelSession(wsPeer, {
			report: (message) => {
				logger.debug({ deviceId: context.deviceId }, `隧道：${message}`);
			},
			onClosed: (reason) => {
				logger.debug({ deviceId: context.deviceId, reason }, "隧道路由已清理");
			},
			onToken: (token) => {
				// relay 用它在需要时换取 DSH 会话 cookie 并自行持有；
				// 这里不记录 token 本身（等价于目标机控制权）。
				rememberToken(context.deviceId, token);
				logger.debug(
					{ deviceId: context.deviceId, present: token !== "" },
					"收到插件的 launch token 上报",
				);
			},
		});
		context.session = session;

		const liveTunnel: LiveTunnel = {
			deviceId: context.deviceId,
			deviceName: context.deviceName,
			peer: wsPeer,
			session,
			connectedAt: Date.now(),
			remoteAddress,
		};
		const result = tunnelRegistry().attach(liveTunnel);

		if (result.kind === "rejected") {
			logger.warn(
				{ deviceId: context.deviceId, reason: result.reason },
				"隧道接入被拒：注册表拒绝",
			);
			peer.close(1008, result.reason);
			return;
		}
		context.tunnel = liveTunnel;

		if (result.replaced !== undefined) {
			// 同一设备重复连接：保留新的、关掉旧的，避免请求被路由到死连接。
			logger.warn(
				{ deviceId: context.deviceId, oldSince: result.replaced.connectedAt },
				"同一设备重复连接，已替换旧隧道",
			);
			result.replaced.peer.close(1000, "replaced by a newer connection");
		}

		logger.info(
			{
				deviceId: context.deviceId,
				name: context.deviceName,
				remoteAddress,
			},
			"隧道已建立",
		);

		// 等待插件发 hello；relay 在收到后回 welcome 完成协商。

		// 记录最近一次接入（审计）；失败不影响隧道本身。
		void markDeviceSeen(context.deviceId, remoteAddress).catch(
			(error: unknown) => {
				logger.warn(
					{ deviceId: context.deviceId, err: error },
					"更新设备最近接入信息失败",
				);
			},
		);
	},

	/** 收到插件的一帧：按原始类型分流文本/二进制，交给会话路由。 */
	message(peer, message) {
		const context = peer.context as TunnelPeerContext;
		const session = context.session;
		if (session === undefined) return;

		// CrossWS 把有效负载规范化成 `string | Uint8Array`，直接看原始类型即可。
		// 不能用 text() 判断：它会把二进制帧转成字符串（有损）。
		if (typeof message.rawData === "string") {
			session.handleInbound(message.rawData, undefined);
			return;
		}
		session.handleInbound(undefined, message.uint8Array());
	},

	/** 连接关闭：注销并终结所有流。 */
	close(peer, details) {
		const context = peer.context as TunnelPeerContext;
		context.session?.dispose(details?.reason ?? "closed");

		// 只有仍是「当前这条隧道」时才注销并清理状态：同一设备重连时旧连接的
		// close 晚于新连接的 attach，无条件注销会把新连接删掉（见 registry.detach）。
		const removed =
			context.tunnel === undefined
				? undefined
				: tunnelRegistry().detach(context.deviceId, context.tunnel);
		if (removed === undefined) return;

		// 只清 in-flight 换取；token 与已换取的 cookie 保留——重连时若目标机
		// 进程未重启，token 不变，cookie 仍可用（失效由上游 401 判定）。
		forgetDevice(context.deviceId);
		logger.info(
			{
				deviceId: context.deviceId,
				code: details?.code,
				reason: details?.reason,
			},
			"隧道已断开",
		);
	},

	/** 连接错误：同样要清理，否则注册表会留下死隧道。 */
	error(peer, error) {
		const context = peer.context as TunnelPeerContext;
		logger.error({ deviceId: context.deviceId, err: error }, "隧道连接错误");
		context.session?.dispose("transport error");
		if (context.tunnel !== undefined) {
			tunnelRegistry().detach(context.deviceId, context.tunnel);
		}
	},
});
