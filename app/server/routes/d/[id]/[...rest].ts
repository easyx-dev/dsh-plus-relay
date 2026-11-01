/**
 * 浏览器 WebSocket 隧道端点：`/d/<deviceId>/api/remote.mux`。
 *
 * ## 为什么是 `/d/[id]/[...rest]` 这个路由
 *
 * 它覆盖 `/d/<id>/` 下的全部路径：普通 HTTP 已被隧道中间件处理，升级请求
 * 落到这里。路由层级把作用域限死在 `/d/` 内，既不会像根 catch-all 那样
 * 把全站 HTTP 变成 426，也不需要再自造一层「路径 → 端点」的分发表。
 *
 * DSH 的 WS 路径（源码核实）：
 *   - `/api/remote.mux` —— Remote 流多路复用，**必需**；不通则 GUI 卡在「连接中」
 *   - `/inspector/devtools/cdp` —— 实验性检查器，未启用时不注册
 *
 * ## 设备来自 URL，不是 Host
 *
 * 设备 ID 是 `/d/<id>/` 那段（数据库主键）。Host 只用来保持 cookie 的
 * authority 一致，**不再用于选择设备**。
 *
 * ⚠️ h3 的 `upgrade(request)` **不注入路由参数**（实测 `context` 为 null），
 * 因此 id 从 pathname 自行解析。
 *
 * ## 这里必须做 WS 帧转换（不是简单的字节透传）
 *
 * 隧道协议把已升级套接字当作**原始字节流**：插件把负载原样写进上游裸 socket，
 * 也把上游原始字节回传。浏览器侧却只有 crossws 解码后的**消息体**。两边直接
 * 对接时 DSH 收到的是裸 JSON 而不是 WS 帧，会以 1002 关闭连接、前端永久
 * 「重新连接中」。因此上行要重新编掩码帧，下行要拆帧并重组分片，
 * 细节见 `#/tunnel/ws-frame`。
 *
 * ## 生命周期
 *
 * `upgrade` 里完成浏览器认证、注入 relay 持有的 DSH cookie 并与插件协商，
 * 把流 id 与会话放进 `peer.context`；`open` 绑定套接字并建立帧解码器；
 * `message` 编帧上行；`close` 释放上游。
 */

import { defineWebSocketHandler } from "nitro";
import type { Peer } from "crossws";
import { logger } from "#/shared-services/logger";
import { verifyAdminCookie } from "#/tunnel/admin-auth.server";
import {
	dshCookieFor,
	invalidateDshSession,
} from "#/tunnel/dsh-session.server";
import { parseDevicePath } from "#/tunnel/host";
import { proxyUpgrade } from "#/tunnel/proxy";
import { tunnelRegistry } from "#/tunnel/registry";
import type { TunnelSession } from "#/tunnel/session";
import {
	createServerFrameDecoder,
	encodeClientFrame,
	type ServerFrameDecoder,
	WS_OPCODE,
} from "#/tunnel/ws-frame";

/** `peer.context` 上携带的字段。 */
interface MuxPeerContext extends Record<string, unknown> {
	deviceId?: string;
	streamId?: number;
	host?: string;
	/** 协商成功时的会话；连上后不再按 deviceId 重查（避免重连后串流）。 */
	session?: TunnelSession;
	/** 上行字节 → WS 帧的增量解码器。 */
	decoder?: ServerFrameDecoder;
}

const TEXT_DECODER = new TextDecoder();
const TEXT_ENCODER = new TextEncoder();

/**
 * 把上游的关闭帧原样转成浏览器侧的关闭。
 *
 * @param peer - 浏览器对端。
 * @param payload - 关闭帧载荷（2 字节状态码 + 可选原因）。
 */
function closeFromFrame(peer: Peer, payload: Uint8Array): void {
	const code =
		payload.byteLength >= 2
			? ((payload[0] as number) << 8) | (payload[1] as number)
			: 1000;
	const reason =
		payload.byteLength > 2
			? TEXT_DECODER.decode(payload.subarray(2)).slice(0, 120)
			: "";
	peer.close(code === 1005 || code === 1006 ? 1000 : code, reason);
}

/**
 * 把一帧上游数据交给浏览器。
 *
 * 数据帧按原始类型转发（文本/二进制），ping 回 pong，close 收尾，pong 忽略。
 *
 * @param peer - 浏览器对端。
 * @param context - 当前 mux 上下文。
 * @param frame - 解出的帧。
 * @returns 是否需要停止后续转发（收到关闭帧后）。
 */
function forwardFrame(
	peer: Peer,
	context: MuxPeerContext,
	frame: { opcode: number; payload: Uint8Array },
): boolean {
	switch (frame.opcode) {
		case WS_OPCODE.text:
			peer.send(TEXT_DECODER.decode(frame.payload));
			return false;
		case WS_OPCODE.binary:
			peer.send(frame.payload);
			return false;
		case WS_OPCODE.ping:
			context.session?.sendSocket(
				context.streamId as number,
				encodeClientFrame(WS_OPCODE.pong, frame.payload),
			);
			return false;
		case WS_OPCODE.close:
			closeFromFrame(peer, frame.payload);
			return true;
		default:
			return false;
	}
}

/**
 * 构造一个隧道路由处理器。
 *
 * @param label - 诊断用的路径标签。
 * @returns Nitro WebSocket handler。
 */
function tunnelSocketHandler(label: string) {
	return defineWebSocketHandler({
		/** 认证 + 与插件协商升级。 */
		async upgrade(request) {
			const host = request.headers.get("host") ?? "";
			const url = new URL(request.url);

			// h3 不注入路由参数，设备 ID 由 pathname 自行解析。
			// 解析必须先于鉴权：传输凭据是**绑定到具体设备**的，校验它需要 deviceId。
			const device = parseDevicePath(url.pathname);
			if (device === undefined) {
				throw new Response("not found", { status: 404 });
			}
			// 设备名下的**所有**升级请求都走同一条隧道：DSH 除 mux 外还有终端等
			// WS 端点，历史上只认 /api/remote.mux 会把它们全部 404。
			logger.debug(
				{ deviceId: device.deviceId, path: device.rest, label },
				"隧道 WS 升级请求",
			);

			// 与 HTTP 中间件同口径：管理端 cookie（单人部署下唯一身份）。
			// 浏览器无法给 WebSocket 设置自定义 header，cookie 是这条通道上
			// 唯一可行的凭据载体。
			const admin = await verifyAdminCookie(request.headers.get("cookie"));
			if (admin === undefined) {
				logger.info({ host, label }, "隧道 WS 访问被拒：未登录");
				throw new Response("unauthorized", { status: 401 });
			}

			const tunnel = tunnelRegistry().findByDevice(device.deviceId);
			if (tunnel === undefined) {
				logger.warn(
					{ deviceId: device.deviceId, label },
					"隧道 WS 请求失败：该设备没有在线隧道",
				);
				throw new Response("no tunnel", { status: 503 });
			}

			// relay 持有的 DSH cookie：浏览器只带 relay 的登录态，DSH 凭据由 relay 注入。
			const dshCookie = await dshCookieFor(
				tunnel.session,
				device.deviceId,
				host,
			);

			// 与插件协商升级；失败时如实回放上游状态而不是笼统 502。
			const outcome = await proxyUpgrade(tunnel.session, request, {
				path: `${device.rest}${url.search}`,
				...(dshCookie === undefined ? {} : { dshCookie }),
			});
			if (outcome.kind === "refused" && outcome.status === 401) {
				invalidateDshSession(device.deviceId);
			}
			if (outcome.kind === "refused") {
				throw new Response("upstream refused upgrade", {
					status: outcome.status,
					headers: outcome.headers,
				});
			}
			if (outcome.kind === "error") {
				logger.error(
					{ host, label, message: outcome.message },
					"隧道 WS 协商失败",
				);
				throw new Response(`upgrade failed: ${outcome.message}`, {
					status: 502,
				});
			}

			logger.debug(
				{
					deviceId: tunnel.deviceId,
					user: `admin:${admin.username}`,
					streamId: outcome.streamId,
					label,
				},
				"隧道 WS 协商成功",
			);

			return {
				context: {
					deviceId: tunnel.deviceId,
					streamId: outcome.streamId,
					host,
					session: tunnel.session,
				},
			};
		},

		/** 绑定浏览器套接字到已协商的流，并建立上行帧解码器。 */
		open(peer) {
			const context = peer.context as MuxPeerContext;
			if (context.session === undefined || context.streamId === undefined) {
				peer.close(1011, "tunnel disappeared before the socket opened");
				return;
			}

			const decoder = createServerFrameDecoder();
			context.decoder = decoder;
			const bound = context.session.bindSocket(context.streamId, {
				write: (bytes) => {
					for (const frame of decoder.push(bytes)) {
						if (forwardFrame(peer, context, frame)) return;
					}
				},
				end: (reason) => {
					// 上游结束：用 1000 正常关闭；reason 可能是错误信息，原样带上便于排查。
					peer.close(1000, reason.slice(0, 120));
				},
			});

			if (!bound) {
				peer.close(1011, "stream was already released");
			}
		},

		/** 浏览器 → 插件：把消息体重新编成掩码帧。 */
		message(peer, message) {
			const context = peer.context as MuxPeerContext;
			if (context.session === undefined || context.streamId === undefined) {
				return;
			}

			const isText = typeof message.rawData === "string";
			const payload = isText
				? TEXT_ENCODER.encode(message.rawData as string)
				: message.uint8Array();
			context.session.sendSocket(
				context.streamId,
				encodeClientFrame(
					isText ? WS_OPCODE.text : WS_OPCODE.binary,
					payload,
				),
			);
		},

		/** 浏览器断开：通知插件释放上游。 */
		close(peer) {
			const context = peer.context as MuxPeerContext;
			if (context.session === undefined || context.streamId === undefined) {
				return;
			}
			context.session.closeSocket(context.streamId, "browser closed");
		},

		/** 传输错误：同样要释放，否则上游流会泄漏。 */
		error(peer, error) {
			const context = peer.context as MuxPeerContext;
			logger.warn(
				{ deviceId: context.deviceId, label, err: error },
				"隧道 WS 传输错误",
			);
			if (context.session === undefined || context.streamId === undefined) {
				return;
			}
			context.session.closeSocket(context.streamId, "browser socket error");
		},
	});
}

export default tunnelSocketHandler("/d/:id/api/remote.mux");
