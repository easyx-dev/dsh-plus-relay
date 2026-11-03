/**
 * frp 转发适配器：把 `/d/<deviceId>/…` 的请求送进 frps 的 vhost。
 *
 * ## 为什么需要它（frp 替代不了的 200 行）
 *
 * frp 负责传输，但四件事只有 DSH 侧知道：
 *   1. **剥前缀**：DSH 只认 origin-root 路由；frp 不改写 path（实测）
 *   2. **路由键改写**：relay 发给 frps 的 Host 必须是 `<id>.relay-internal`，
 *      由 frpc 的 hostHeaderRewrite 改回 relay 域名（实测对 HTTP 与 WS 都生效）
 *   3. **丢弃浏览器 cookie**：`admin_token` 属于 relay，不能进目标机
 *   4. **凭据由目标机侧持有**：relay 不注入 DSH cookie、也不剥 set-cookie
 *
 * ## 为什么不直接改 Host 成 relay 域名
 *
 * frps 按 Host 选代理（vhost 路由）。若这里就写成 relay 域名，frps 无法定位设备，
 * 所有设备会命中同一个 host 规则。因此这一段必须是容器内的虚拟域名。
 */

import type { ClientRequest, IncomingHttpHeaders } from "node:http";
import { request as httpRequest } from "node:http";
import { frpInternalDomain } from "./frp-hooks.server.js";

/** frps vhost 的 loopback 地址（容器内，永不对外）。 */
export const FRP_VHOST_HOST = process.env.FRP_VHOST_HOST ?? "127.0.0.1";

/** frps vhost 端口。 */
export const FRP_VHOST_PORT = Number(process.env.FRP_VHOST_PORT ?? "8080");

/** 一次 frp 转发的目标。 */
export interface FrpTarget {
	/** 剥掉挂载前缀后、以 `/` 开头的上游路径（含查询串）。 */
	readonly path: string;
	/** 设备主键，用于推导容器内路由键。 */
	readonly deviceId: string;
}

/**
 * 构造发往 frps 的请求头。
 *
 * 逐项说明：
 *   - `host` 必须是设备虚拟域名：frps 靠它选代理
 *   - `cookie` 一律删除：浏览器带来的是 relay 的 admin_token，与目标机无关
 *   - 逐跳头删除：本跳是新连接，由 Node/frps 各自决定分块
 *
 * @param incoming - 浏览器请求头。
 * @param target - 转发目标。
 * @returns 发往 frps 的头表。
 */
export function toFrpHeaders(
	incoming: Headers,
	target: FrpTarget,
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [name, value] of incoming.entries()) {
		const lower = name.toLowerCase();
		if (HOP_BY_HOP.has(lower)) continue;
		// 浏览器只与 relay 认证；它的 cookie 不该出现在目标机。
		if (lower === "cookie") continue;
		out[lower] = value;
	}
	out.host = frpInternalDomain(target.deviceId);
	return out;
}

/** 逐跳头：不应跨这道转发边界。 */
const HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"host",
]);

/**
 * 响应侧逐跳头。
 *
 * 与旧的隧道实现不同，这里**不剥 set-cookie**：凭据由目标机侧持有，目标机代理
 * 已经剥过一道。若这里再剥，会把目标机刻意下发的业务 cookie（例如清空指令）
 * 也一并吞掉，反而制造不一致。
 */
const RESPONSE_HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

/**
 * 经 frps 转发一个普通 HTTP 请求。
 *
 * ## 为什么必须用 `node:http` 而不是 `fetch`
 *
 * **undici（Node 的 fetch）会忽略自定义 `Host` 头**，改用目标地址重算 authority。
 * 而 frps 恰恰按 `Host` 选代理：Host 一旦不是 `<id>.relay-internal`，frps 就选不到
 * 设备，直接回它自己的 404 页面（症状是「relay 明明转发成功，浏览器却看到 frp 的错页」）。
 *
 * 这是文档 §12 V19 记录过的同一根因——目标机侧换取 cookie 时也踩过一次。
 *
 * ## 流式
 *
 * 请求体与响应体都不整段缓冲：边读边写，300MB 上传与 SSE 长响应都不受中转内存限制。
 *
 * @param request - 浏览器请求。
 * @param target - 转发目标。
 * @returns 上游响应（状态、头与流）。
 */
export function proxyToFrp(
	request: Request,
	target: FrpTarget,
): Promise<Response> {
	const headers = toFrpHeaders(request.headers, target);

	return new Promise<Response>((resolve, reject) => {
		const upstream = httpRequest({
			host: FRP_VHOST_HOST,
			port: FRP_VHOST_PORT,
			method: request.method,
			path: target.path,
			headers,
		});

		upstream.on("error", reject);

		upstream.on("response", (res) => {
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					res.on("data", (chunk: Buffer) => {
						controller.enqueue(new Uint8Array(chunk));
					});
					res.on("end", () => {
						try {
							controller.close();
						} catch {
							// 消费者可能已经取消。
						}
					});
					res.on("error", (error: Error) => {
						try {
							controller.error(error);
						} catch {
							// 同上。
						}
					});
				},
				cancel() {
					res.destroy();
				},
			});

			resolve(
				new Response(body, {
					status: res.statusCode ?? 502,
					headers: toResponseHeaders(res.headers),
				}),
			);
		});

		// 请求体不缓冲：直接泵。浏览器中断时销毁上游连接，避免泄漏。
		pumpBody(request.body, upstream);
		request.signal.addEventListener("abort", () => upstream.destroy(), {
			once: true,
		});
	});
}

/**
 * 把 Node 响应头转成 `Headers`。
 *
 * `set-cookie` 在 Node 里是数组，必须逐条 append；拼成一行会让浏览器把多条
 * cookie 当成一条（属性被吞）。
 *
 * @param raw - Node 的 response.headers。
 * @returns 响应头。
 */
function toResponseHeaders(raw: IncomingHttpHeaders): Headers {
	const headers = new Headers();
	for (const [name, value] of Object.entries(raw)) {
		if (value === undefined) continue;
		if (RESPONSE_HOP_BY_HOP.has(name.toLowerCase())) continue;
		if (Array.isArray(value)) {
			for (const one of value) headers.append(name, one);
			continue;
		}
		headers.append(name, value);
	}
	return headers;
}

/**
 * 把请求体泵进上游请求。
 *
 * 用 `write` 的返回值做背压：写满时等 `drain`，否则慢上游会让内存无界增长。
 *
 * @param body - 请求体流（可为 null）。
 * @param upstream - 上游请求。
 */
function pumpBody(
	body: ReadableStream<Uint8Array> | null,
	upstream: ClientRequest,
): void {
	if (body === null) {
		upstream.end();
		return;
	}
	const reader = body.getReader();
	const pump = async (): Promise<void> => {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!upstream.write(value)) {
				await new Promise<void>((resolve) => {
					upstream.once("drain", () => resolve());
				});
			}
		}
		upstream.end();
	};
	void pump().catch(() => upstream.destroy());
}

/**
 * 把浏览器的 WebSocket 升级转给 frps。
 *
 * ## 为什么这一跳不能复用普通 HTTP 的转发
 *
 * 普通请求用 `node:http` 发一次就完；升级要**接管套接字**并双向搬运，`fetch` 与
 * `http.request` 都表达不了。因此这里手写升级请求、解析 101，然后进入字节流对拷。
 *
 * ## 为什么两端可以直接对拷
 *
 * 浏览器侧由 crossws 解码成消息，但 frps 到了目标机之后 frpc 是把**原始字节**
 * 写进上游 socket 的（DSH 的 mux 就是标准 WS 服务端）。所以在 relay 这一跳，
 * 最省事也最不容易出错的做法是把浏览器侧重新编码成帧、把 frps 侧的字节原样
 * 写回——语义上等价于「relay 是个 WS 客户端」。
 *
 * 这里只做「升级握手 + 字节搬运」：不做帧解析，帧语义由两端各自的 WS 栈处理。
 */

import { connect as netConnect, type Socket } from "node:net";

/** 升级协商的结果。 */
export type FrpUpgradeOutcome =
	| {
			readonly kind: "upgraded";
			readonly socket: Socket;
			readonly head: Buffer;
	  }
	| {
			readonly kind: "refused";
			readonly status: number;
			readonly headers: string;
	  }
	| { readonly kind: "error"; readonly message: string };

/**
 * 对 frps 发起一次 WebSocket 升级，成功后交回裸套接字。
 *
 * @param path - 已剥掉 /d/<id> 前缀的路径（含查询串）。
 * @param deviceId - 设备主键，用于推导容器内路由键。
 * @param headers - 浏览器带来的握手头。
 * @returns 升级结果；成功时调用方拥有该套接字。
 */
export function upgradeToFrp(
	path: string,
	deviceId: string,
	headers: Headers,
	/** 目标覆盖，仅测试使用（生产走 FRP_VHOST_* 常量）。 */
	target: { readonly host: string; readonly port: number } = {
		host: FRP_VHOST_HOST,
		port: FRP_VHOST_PORT,
	},
): Promise<FrpUpgradeOutcome> {
	return new Promise<FrpUpgradeOutcome>((resolve) => {
		const socket = netConnect({ host: target.host, port: target.port });
		const lines = [`GET ${path} HTTP/1.1`];
		// 逐跳头不透传，但**握手必需的两个头要主动写出**：它们是「这是一次升级」
		// 的唯一信号，少写就会退化成普通 GET，frps 按 200/426 回而不是 101。
		for (const [name, value] of headers.entries()) {
			const lower = name.toLowerCase();
			if (UPGRADE_DROP.has(lower)) continue;
			if (lower === "host" || lower === "cookie") continue;
			lines.push(`${name}: ${value}`);
		}
		lines.push(`host: ${frpInternalDomain(deviceId)}`);
		lines.push("connection: Upgrade");
		lines.push("upgrade: websocket");
		socket.write(`${lines.join("\r\n")}\r\n\r\n`);

		let buffer = Buffer.alloc(0);
		const onData = (chunk: Buffer): void => {
			buffer = Buffer.concat([buffer, chunk]);
			const end = buffer.indexOf("\r\n\r\n");
			if (end === -1) return;
			socket.off("data", onData);

			const head = buffer.subarray(0, end).toString("latin1");
			const rest = buffer.subarray(end + 4);
			const statusLine = head.split("\r\n", 1)[0] ?? "";
			const match = /^HTTP\/1\.[01] (\d{3})/u.exec(statusLine);
			const status = match?.[1] === undefined ? 502 : Number(match[1]);

			if (status !== 101) {
				socket.destroy();
				resolve({ kind: "refused", status, headers: head });
				return;
			}
			resolve({ kind: "upgraded", socket, head: rest });
		};

		socket.on("data", onData);
		socket.on("error", (error: Error) => {
			socket.off("data", onData);
			resolve({ kind: "error", message: error.message });
		});
		socket.on("close", () => {
			socket.off("data", onData);
			resolve({
				kind: "error",
				message: "frps closed before the upgrade completed",
			});
		});
	});
}

/** 升级握手时不应转发的头。 */
const UPGRADE_DROP = new Set([
	"connection",
	"keep-alive",
	"proxy-connection",
	"transfer-encoding",
	"upgrade",
	"host",
	"cookie",
]);
