/**
 * 浏览器 WebSocket 隧道端点：`/d/<deviceId>/…` 下的升级请求。
 *
 * ## 为什么是 `/d/[id]/[...rest]`
 *
 * 它覆盖 `/d/<id>/` 下的全部路径：普通 HTTP 由隧道中间件处理，升级请求落到这里。
 * 路由层级把作用域限死在 `/d/` 内，既不会像根 catch-all 那样把全站 HTTP 变成 426，
 * 也不需要自造一层「路径 → 端点」的分发表。
 *
 * DSH 的 WS 路径（源码核实）：
 *   - `/api/remote.mux` —— Remote 流多路复用，**必需**；不通则 GUI 卡在「连接中」
 *   - `/inspector/devtools/cdp` —— 实验性检查器，未启用时不注册
 *
 * ## 数据面是 frp
 *
 * relay 在这里只做两件事：认证 + 把浏览器套接字与 frps 的套接字桥接起来。
 * 不再做帧级手术（掩码帧重编、分片重组）——两端都是真正的 WS 端点，中间这一跳
 * 只需搬运字节。
 *
 * ## 设备来自 URL，不是 Host
 *
 * 设备 ID 是 `/d/<id>/` 那段（数据库主键）。Host 只用于推导容器内路由键。
 *
 * ⚠️ h3 的 `upgrade(request)` **不注入路由参数**（实测 `context` 为 null），
 * 因此 id 从 pathname 自行解析。
 */

import type { Socket } from "node:net";
import { defineWebSocketHandler } from "nitro";
import { getDevice } from "#/services/device/device.server";
import { logger } from "#/shared-services/logger";
import { verifyAdminCookie } from "#/tunnel/admin-auth.server";
import { isDeviceFresh } from "#/tunnel/frp-hooks.server";
import { upgradeToFrp } from "#/tunnel/frp-proxy.server";
import { parseDevicePath } from "#/tunnel/host";

/** `peer.context` 上携带的字段。 */
interface MuxPeerContext extends Record<string, unknown> {
	/** 与 frps 已建立的裸套接字。 */
	frpSocket?: Socket;
}

const TEXT_ENCODER = new TextEncoder();

export default defineWebSocketHandler({
	/** 认证 + 与 frps 协商升级。 */
	async upgrade(request) {
		const host = request.headers.get("host") ?? "";
		const url = new URL(request.url);

		// h3 不注入路由参数，设备 ID 由 pathname 自行解析。
		const device = parseDevicePath(url.pathname);
		if (device === undefined) {
			throw new Response("not found", { status: 404 });
		}
		logger.debug(
			{ deviceId: device.deviceId, path: device.rest },
			"隧道 WS 升级请求",
		);

		// 与 HTTP 中间件同口径：管理端 cookie（单人部署下唯一身份）。
		// 浏览器无法给 WebSocket 设置自定义 header，cookie 是这条通道上唯一可行的
		// 凭据载体。
		const admin = await verifyAdminCookie(request.headers.get("cookie"));
		if (admin === undefined) {
			logger.info({ host }, "隧道 WS 访问被拒：未登录");
			throw new Response("unauthorized", { status: 401 });
		}

		// 未注册设备 404、离线 503：与普通 HTTP 同口径，不泄露本 relay 有哪些设备。
		const known = await getDevice(device.deviceId);
		if (known === undefined) {
			throw new Response("not found", { status: 404 });
		}
		if (!isDeviceFresh(device.deviceId)) {
			throw new Response("tunnel is offline", { status: 503 });
		}

		const outcome = await upgradeToFrp(
			`${device.rest}${url.search}`,
			device.deviceId,
			request.headers,
		);
		if (outcome.kind === "refused") {
			// 如实回放上游状态，而不是笼统 502——401 与 404 的处理方式完全不同。
			throw new Response("upstream refused upgrade", { status: outcome.status });
		}
		if (outcome.kind === "error") {
			logger.error(
				{ host, deviceId: device.deviceId, message: outcome.message },
				"frp WS 协商失败",
			);
			throw new Response(`upgrade failed: ${outcome.message}`, { status: 502 });
		}

		logger.debug(
			{ deviceId: device.deviceId, user: `admin:${admin.username}` },
			"frp WS 协商成功",
		);
		return { context: { frpSocket: outcome.socket } };
	},

	/** 绑定套接字：两个方向原样对拷。 */
	open(peer) {
		const context = peer.context as MuxPeerContext;
		const socket = context.frpSocket;
		if (socket === undefined) {
			peer.close(1011, "upstream missing");
			return;
		}

		// frps → 浏览器：**必须解帧**，不能把收到的字节整块塞进 peer.send。
		//
		// frpc↔DSH 之间已经是 WebSocket（DSH 的 /api/remote.mux 就是 WS），frps 的
		// http 代理对这一层是**字节透传**，因此我们拿到的是**完整的 WS 帧**。
		//
		// 早期版本直接 `peer.send(chunk)`，等于把一整个 WS 帧当成消息负载再包一层：
		// 浏览器收到的是一个二进制帧，里面套着 DSH 的 PING 帧。后果是 DSH 的 ping
		// 永远等不到 pong（实测 DSH 因此主动断开，界面上就是一直「重新连接中」）。
		//
		// 反向（浏览器→frps）本来就是帧感知的（见 message 里的 encodeClientFrame），
		// 这里补上对称的另一半。
		const parser = new ServerFrameParser({
			onData: (opcode, payload) => {
				if (opcode === OPCODE_TEXT) peer.send(payload.toString("utf8"));
				else peer.send(payload);
			},
			// PING 必须作为**控制帧**转发（peer.ping），不能塞进数据帧：
			// DSH 的保活就靠它，而收到数据帧不会触发 PONG。
			onPing: (payload) => {
				peer.ping(payload.length === 0 ? undefined : payload);
				// 同时替 DSH 回 PONG。DSH 的 ping 面向的是「直连它的 WS 客户端」，
				// 而那条连接在这一跳被我们终结了：relay 才是 DSH 的 WS 对端。
				//
				// ⚠️ 必须用 **encodeClientFrame**（带掩码），不能用服务端帧：
				// relay 在 frps 面前扮演的是 WS **客户端**（见 upgradeToFrp 与
				// message 里的 encodeClientFrame）。发一个不掩码的帧会让 frps
				// 解析失败并断开——实测症状正是「收到 PING 后立刻 upstream closed」。
				socket.write(encodeClientFrame(OPCODE_PONG, payload));
			},
			// PONG 是 DSH 回给 frpc 的，浏览器侧无需参与。
			onPong: () => {},
			onClose: () => peer.close(1000, "upstream closed"),
		});
		socket.on("data", (chunk: Buffer) => {
			parser.push(chunk);
		});
		socket.on("close", () => {
			peer.close(1000, "upstream closed");
		});
		socket.on("error", () => {
			peer.close(1011, "upstream error");
		});
	},

	/** 浏览器 → frps：重新编成掩码帧（对端是标准 WS 服务端）。 */
	message(peer, message) {
		const context = peer.context as MuxPeerContext;
		const socket = context.frpSocket;
		if (socket === undefined) return;

		// crossws 已经解了掩码，而 frps 期待标准客户端帧，因此这里必须重编。
		const isText = typeof message.rawData === "string";
		const payload = isText
			? TEXT_ENCODER.encode(message.rawData as string)
			: message.uint8Array();
		socket.write(encodeClientFrame(isText ? 0x1 : 0x2, payload));
	},

	/** 浏览器断开：销毁到 frps 的套接字，让 frpc 释放上游连接。 */
	close(peer) {
		const context = peer.context as MuxPeerContext;
		context.frpSocket?.destroy();
	},
});


/**
 * 把一个客户端 WS 帧编成掩码帧。
 *
 * 浏览器到 relay 这一段由 crossws 解码，因此消息体是裸字节；relay 到 frps 这一段
 * 要冒充 WS 客户端，就必须按 RFC 6455 重新加上掩码。
 *
 * @param opcode - 帧类型（0x1 文本 / 0x2 二进制）。
 * @param payload - 消息体。
 * @returns 可写入套接字的完整帧。
 */
function encodeClientFrame(opcode: number, payload: Uint8Array): Buffer {
	const length = payload.byteLength;
	let header: Buffer;
	if (length < 126) {
		header = Buffer.from([0x80 | opcode, 0x80 | length]);
	} else if (length < 65_536) {
		header = Buffer.alloc(4);
		header[0] = 0x80 | opcode;
		header[1] = 0x80 | 126;
		header.writeUInt16BE(length, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = 0x80 | opcode;
		header[1] = 0x80 | 127;
		header.writeBigUInt64BE(BigInt(length), 2);
	}
	// 掩码密钥：RFC 要求客户端帧必须掩码，内容随机即可。
	const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
	const masked = Buffer.alloc(length);
	for (let i = 0; i < length; i += 1) {
		masked[i] = (payload[i] as number) ^ (mask[i % 4] as number);
	}
	return Buffer.concat([header, mask, masked]);
}
/** 帧类型（RFC 6455 §5.2）。 */
const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

/** 解析回调：数据帧与控制帧分开，因为调用方对它们的处理完全不同。 */
interface ServerFrameHandlers {
	/** 文本或二进制消息（已重组分片）。 */
	readonly onData: (opcode: number, payload: Buffer) => void;
	/** 收到 PING（需要回 PONG）。 */
	readonly onPing: (payload: Buffer) => void;
	/** 收到 PONG。 */
	readonly onPong: (payload: Buffer) => void;
	/** 收到 CLOSE。 */
	readonly onClose: () => void;
}

/**
 * 解析 **服务端发来的** WebSocket 帧（不掩码）。
 *
 * ## 为什么必须自己解帧
 *
 * frps 对 frpc 那一层是字节透传，而 frpc 的后端（DSH 的 `/api/remote.mux`）本身
 * 就是 WebSocket。所以 relay 从 frps 收到的字节**已经是完整帧**，必须解帧后再交给
 * crossws 重新编码。否则等于帧套帧：浏览器收到「一个二进制帧里装着 PING 帧」，
 * DSH 的 ping 永远等不到 pong，最终主动断开——界面上就是一直「重新连接中」。
 *
 * ## 边界
 *
 * TCP 是字节流：一次 data 事件可能只有半个帧，也可能含多个帧，所以状态要在多次
 * push 之间保持。分片（continuation）按 RFC 累积后再交付。
 */
class ServerFrameParser {
	private buffer: Buffer = Buffer.alloc(0);
	/** 分片累积：首帧的 opcode 与已收负载。 */
	private fragmentOpcode: number | undefined;
	private fragments: Buffer[] = [];

	constructor(private readonly handlers: ServerFrameHandlers) {}

	/** 喂入一段原始字节。 */
	push(chunk: Buffer): void {
		this.buffer =
			this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
		// 一次可能解开多个帧，循环直到数据不足。
		while (this.parseOne()) {
			/* 继续 */
		}
	}

	/** 尝试解析一个完整帧；数据不足时返回 false 并保留剩余字节。 */
	private parseOne(): boolean {
		const buf = this.buffer;
		if (buf.length < 2) return false;

		const first = buf[0] as number;
		const second = buf[1] as number;
		const fin = (first & 0x80) !== 0;
		const opcode = first & 0x0f;
		const masked = (second & 0x80) !== 0;
		let length = second & 0x7f;
		let offset = 2;

		if (length === 126) {
			if (buf.length < offset + 2) return false;
			length = buf.readUInt16BE(offset);
			offset += 2;
		} else if (length === 127) {
			if (buf.length < offset + 8) return false;
			const big = buf.readBigUInt64BE(offset);
			// 防御：长度离谱说明流已错位，丢弃剩余数据而不是死循环。
			if (big > BigInt(64 * 1024 * 1024)) {
				this.buffer = Buffer.alloc(0);
				return false;
			}
			length = Number(big);
			offset += 8;
		}

		// 服务端帧不该带掩码；真要带了也得跳过那 4 字节密钥。
		if (masked) offset += 4;
		if (buf.length < offset + length) return false;

		const payload = buf.subarray(offset, offset + length);
		this.buffer = buf.subarray(offset + length);

		if (opcode === OPCODE_PING) {
			this.handlers.onPing(payload);
			return true;
		}
		if (opcode === OPCODE_PONG) {
			this.handlers.onPong(payload);
			return true;
		}
		if (opcode === OPCODE_CLOSE) {
			this.handlers.onClose();
			return true;
		}

		if (opcode === OPCODE_CONTINUATION) {
			if (this.fragmentOpcode === undefined) return true; // 孤立分片：忽略
			this.fragments.push(Buffer.from(payload));
		} else {
			this.fragmentOpcode = opcode;
			this.fragments = [Buffer.from(payload)];
		}

		if (fin && this.fragmentOpcode !== undefined) {
			const op = this.fragmentOpcode;
			const whole = Buffer.concat(this.fragments);
			this.fragmentOpcode = undefined;
			this.fragments = [];
			if (op === OPCODE_TEXT || op === OPCODE_BINARY)
				this.handlers.onData(op, whole);
		}
		return true;
	}
}
