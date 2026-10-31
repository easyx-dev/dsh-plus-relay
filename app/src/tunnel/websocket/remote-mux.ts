/**
 * 浏览器 WebSocket 隧道端点：`/d/<deviceId>/api/remote.mux`。
 *
 * ## 为什么由中间件按精确路径分发
 *
 * 实测：catch-all 形式的 WebSocket 路由会让**所有**普通 HTTP 请求变成
 * 426 Upgrade Required，直接打断管理端 SSR。因此由
 * `server/middleware/websocket.ts` 精确匹配后分发到这里，普通 HTTP 仍由
 * `server/middleware/tunnel.ts` 回灌。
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
 * ## 生命周期
 *
 * `upgrade` 里完成浏览器认证、注入 relay 持有的 DSH cookie 并与插件协商，
 * 把流 id 放进 `peer.context`；`open` 绑定套接字、`message` 双向透传、
 * `close` 释放。
 */

import { defineWebSocketHandler } from "nitro";
import { logger } from "#/shared-services/logger";
import { verifyAdminCookie } from "#/tunnel/admin-auth.server";
import {
	readDevicePass,
	verifyDevicePass,
} from "#/tunnel/device-ticket.server";
import {
	dshCookieFor,
	invalidateDshSession,
} from "#/tunnel/dsh-session.server";
import { parseDevicePath } from "#/tunnel/host";
import { proxyUpgrade } from "#/tunnel/proxy";
import { tunnelRegistry } from "#/tunnel/registry";

/** `peer.context` 上携带的字段。 */
interface MuxPeerContext extends Record<string, unknown> {
	deviceId?: string;
	streamId?: number;
	host?: string;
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

			// 与 HTTP 中间件同口径的两种通过方式：管理员 cookie，
			// 或该设备的传输凭据（由一次性票据换得，见 device-ticket.server.ts）。
			// 浏览器无法给 WebSocket 设置自定义 header，所以这里不可能用 Bearer。
			const cookieHeader = request.headers.get("cookie");
			const admin = await verifyAdminCookie(cookieHeader);
			if (admin === undefined) {
				const pass = readDevicePass(cookieHeader);
				if (pass === undefined || !verifyDevicePass(pass, device.deviceId)) {
					logger.info({ host, label }, "隧道 WS 访问被拒：未通过 relay 认证");
					throw new Response("unauthorized", { status: 401 });
				}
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
					// 管理员显示用户名；客户端访问者用设备 id 前缀标识（不泄露用户 id）。
					user:
						admin !== undefined
							? `admin:${admin.username}`
							: `client@${device.deviceId.slice(0, 8)}`,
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
				},
			};
		},

		/** 绑定浏览器套接字到已协商的流。 */
		open(peer) {
			const context = peer.context as MuxPeerContext;
			const tunnel =
				context.deviceId === undefined
					? undefined
					: tunnelRegistry().findByDevice(context.deviceId);
			if (tunnel === undefined || context.streamId === undefined) {
				peer.close(1011, "tunnel disappeared before the socket opened");
				return;
			}

			const bound = tunnel.session.bindSocket(context.streamId, {
				write: (bytes) => {
					peer.send(bytes);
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

		/** 浏览器 → 插件：双向透传。 */
		message(peer, message) {
			const context = peer.context as MuxPeerContext;
			const tunnel =
				context.deviceId === undefined
					? undefined
					: tunnelRegistry().findByDevice(context.deviceId);
			if (tunnel === undefined || context.streamId === undefined) return;

			// 浏览器侧的数据统一按字节转发：DSH 的 mux 是 JSON 文本协议，
			// 但保留二进制通道可以让同一套路径承载未来的二进制帧。
			const bytes =
				typeof message.rawData === "string"
					? new TextEncoder().encode(message.rawData)
					: message.uint8Array();
			tunnel.session.sendSocket(context.streamId, bytes);
		},

		/** 浏览器断开：通知插件释放上游。 */
		close(peer) {
			const context = peer.context as MuxPeerContext;
			if (context.deviceId === undefined || context.streamId === undefined)
				return;
			const tunnel = tunnelRegistry().findByDevice(context.deviceId);
			tunnel?.session.closeSocket(context.streamId, "browser closed");
		},

		/** 传输错误：同样要释放，否则上游流会泄漏。 */
		error(peer, error) {
			const context = peer.context as MuxPeerContext;
			logger.warn(
				{ deviceId: context.deviceId, label, err: error },
				"隧道 WS 传输错误",
			);
			if (context.deviceId === undefined || context.streamId === undefined)
				return;
			const tunnel = tunnelRegistry().findByDevice(context.deviceId);
			tunnel?.session.closeSocket(context.streamId, "browser socket error");
		},
	});
}

export default tunnelSocketHandler("/d/:id/api/remote.mux");
