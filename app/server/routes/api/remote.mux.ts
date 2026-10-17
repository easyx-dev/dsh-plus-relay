/**
 * 浏览器 WebSocket 隧道路由。
 *
 * ## 为什么是显式路径而不是 catch-all
 *
 * 实测：`[[...].ts]` 形式的 catch-all WebSocket 路由会让**所有**普通 HTTP 请求
 * 变成 426 Upgrade Required，直接打断管理端 SSR。因此这里只注册 DSH 实际使用的
 * 两个 WS 路径，普通 HTTP 由 `server/middleware/tunnel.ts` 处理。
 *
 * DSH 的 WS 路径（源码核实）：
 *   - `/api/remote.mux` —— Remote 流多路复用，**必需**；不通则 GUI 卡在「连接中」
 *   - `/inspector/devtools/cdp` —— 实验性检查器，未启用时不注册
 *
 * ## 非隧道 Host 必须放行
 *
 * Nitro 路由匹配与 Host 无关，若不判断 Host，管理域名上的同名路径会被这里
 * 抢走（并因缺少隧道而 401/404）。所以非隧道 Host 一律返回 404，让管理端
 * 自己处理。
 *
 * ## 生命周期
 *
 * `upgrade` 里完成浏览器认证与插件协商，并把流 id 放进 `peer.context`；
 * `open` 绑定套接字、`message` 双向透传、`close` 释放。
 */

import { defineWebSocketHandler } from "nitro";
import { tunnelRegistry } from "#/tunnel/registry";
import { classifyHost } from "#/tunnel/host";
import { proxyUpgrade } from "#/tunnel/proxy";
import { verifyAdminCookie } from "#/tunnel/admin-auth.server";
import { logger } from "#/shared-services/logger";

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

			// 非隧道域名：不拦截，交给管理端（返回 404 以免暴露本路由）。
			// 管理域名上不该有人连这个 WS 路径；未知域名同样拒绝。
			if (classifyHost(host) !== "tunnel") {
				throw new Response("not found", { status: 404 });
			}

			// 先认证再查隧道：否则「哪些域名已注册」会成为无需登录即可探测的信息。
			const admin = await verifyAdminCookie(request.headers.get("cookie"));
			if (admin === undefined) {
				logger.info({ host, label }, "隧道 WS 访问被拒：未通过 relay 认证");
				throw new Response("unauthorized", { status: 401 });
			}

			const tunnel = tunnelRegistry().findByHost(host);
			if (tunnel === undefined) {
				logger.warn({ host, label }, "隧道 WS 请求失败：该 authority 没有在线隧道");
				throw new Response("no tunnel", { status: 503 });
			}

			// 与插件协商升级；失败时如实回放上游状态而不是笼统 502。
			const outcome = await proxyUpgrade(tunnel.session, request);
			if (outcome.kind === "refused") {
				throw new Response("upstream refused upgrade", {
					status: outcome.status,
					headers: outcome.headers,
				});
			}
			if (outcome.kind === "error") {
				logger.error({ host, label, message: outcome.message }, "隧道 WS 协商失败");
				throw new Response(`upgrade failed: ${outcome.message}`, { status: 502 });
			}

			logger.debug(
				{ host, label, deviceId: tunnel.deviceId, user: admin.username, streamId: outcome.streamId },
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
			if (context.deviceId === undefined || context.streamId === undefined) return;
			const tunnel = tunnelRegistry().findByDevice(context.deviceId);
			tunnel?.session.closeSocket(context.streamId, "browser closed");
		},

		/** 传输错误：同样要释放，否则上游流会泄漏。 */
		error(peer, error) {
			const context = peer.context as MuxPeerContext;
			logger.warn({ deviceId: context.deviceId, label, err: error }, "隧道 WS 传输错误");
			if (context.deviceId === undefined || context.streamId === undefined) return;
			const tunnel = tunnelRegistry().findByDevice(context.deviceId);
			tunnel?.session.closeSocket(context.streamId, "browser socket error");
		},
	});
}

export default tunnelSocketHandler("/api/remote.mux");
