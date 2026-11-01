/**
 * 浏览器侧 WebSocket 帧编解码。
 *
 * ## 为什么 relay 需要自己编帧
 *
 * 隧道协议把「已升级套接字的字节」当作**原始字节流**透传：插件把收到的负载
 * 原样写进上游裸 socket，也把上游 socket 的原始字节原样回传（插件因此不需要
 * 任何 WS 依赖）。而浏览器侧从 crossws 拿到的是**解码后的消息体**，帧头与
 * 掩码已经被剥掉。两端语义不一致时，DSH 收到的是裸 JSON 而不是 WS 帧，
 * 会直接以 1002（protocol error）关闭连接，前端表现为永久「重新连接中」。
 *
 * 因此 relay 必须补这一层转换：
 *
 *   - 浏览器 → 上游：消息体重新编成 FIN=1 的掩码帧（RFC 6455 要求客户端掩码）
 *   - 上游 → 浏览器：字节流拆帧、重组分片，再按文本/二进制交给 crossws
 *
 * 压缩（permessage-deflate）不在此实现：升级时剥掉该扩展，让上游不启用压缩，
 * 避免「帧拆对了但载荷是压缩的」这种更难定位的故障。
 */

/** 一个完整的 WS 帧（数据分片已重组）。 */
export interface WsFrame {
	/** RFC 6455 opcode：1 文本 / 2 二进制 / 8 关闭 / 9 ping / 10 pong。 */
	readonly opcode: number;
	/** 帧载荷（关闭帧含 2 字节状态码 + 原因）。 */
	readonly payload: Uint8Array;
}

/** 用到的 opcode。 */
export const WS_OPCODE = {
	text: 0x1,
	binary: 0x2,
	close: 0x8,
	ping: 0x9,
	pong: 0xa,
} as const;

/** 单条重组消息的上限，防止异常长度把进程内存打满。 */
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/** 生成 4 字节掩码；测试可注入固定值。 */
function randomMask(): Uint8Array {
	const mask = new Uint8Array(4);
	crypto.getRandomValues(mask);
	return mask;
}

/**
 * 编码一个客户端 → 服务端的帧。
 *
 * @param opcode - 帧类型（数据帧或控制帧）。
 * @param payload - 未掩码的载荷。
 * @param mask - 可选的固定掩码（测试用）。
 * @returns 可直接写入上游 socket 的字节。
 */
export function encodeClientFrame(
	opcode: number,
	payload: Uint8Array,
	mask: Uint8Array = randomMask(),
): Uint8Array {
	const length = payload.byteLength;
	const lengthBytes = length < 126 ? 0 : length < 65536 ? 2 : 8;
	const headerLength = 2 + lengthBytes + 4;
	const out = new Uint8Array(headerLength + length);
	out[0] = 0x80 | opcode;
	if (lengthBytes === 0) out[1] = 0x80 | length;
	else if (lengthBytes === 2) {
		out[1] = 0x80 | 126;
		out[2] = (length >> 8) & 0xff;
		out[3] = length & 0xff;
	} else {
		out[1] = 0x80 | 127;
		new DataView(out.buffer).setBigUint64(2, BigInt(length));
	}
	out.set(mask, headerLength - 4);
	for (let i = 0; i < length; i += 1) {
		out[headerLength + i] = (payload[i] as number) ^ (mask[i % 4] as number);
	}
	return out;
}

/** 上游 → 浏览器的增量解码器。 */
export interface ServerFrameDecoder {
	/**
	 * 喂入一段上游字节。
	 *
	 * @param chunk - 任意边界的字节片段。
	 * @returns 本次解析出的完整帧（数据分片已重组）。
	 */
	push(chunk: Uint8Array): WsFrame[];
}

/**
 * 创建一个服务端 → 客户端的增量帧解码器。
 *
 * 数据分片按 RFC 6455 重组：首个数据帧 FIN=0 时记录 opcode，后续
 * continuation（opcode 0）追加，FIN=1 时整体产出。控制帧可以插在分片中间，
 * 按到达顺序立即产出。
 *
 * @returns 解码器。
 */
export function createServerFrameDecoder(): ServerFrameDecoder {
	let buffer = new Uint8Array(0);
	let fragmentedOpcode: number | undefined;
	let fragmented: Uint8Array[] = [];
	let fragmentedBytes = 0;

	const finish = (): WsFrame | undefined => {
		if (fragmentedOpcode === undefined) return undefined;
		const payload = new Uint8Array(fragmentedBytes);
		let offset = 0;
		for (const part of fragmented) {
			payload.set(part, offset);
			offset += part.byteLength;
		}
		const frame: WsFrame = { opcode: fragmentedOpcode, payload };
		fragmentedOpcode = undefined;
		fragmented = [];
		fragmentedBytes = 0;
		return frame;
	};

	return {
		push(chunk: Uint8Array): WsFrame[] {
			const merged = new Uint8Array(buffer.byteLength + chunk.byteLength);
			merged.set(buffer);
			merged.set(chunk, buffer.byteLength);
			buffer = merged;

			const frames: WsFrame[] = [];
			while (buffer.byteLength >= 2) {
				const first = buffer[0] as number;
				const second = buffer[1] as number;
				const fin = (first & 0x80) !== 0;
				const opcode = first & 0x0f;
				const masked = (second & 0x80) !== 0;
				let length = second & 0x7f;
				let offset = 2;

				if (length === 126) {
					if (buffer.byteLength < offset + 2) break;
					length =
						((buffer[offset] as number) << 8) | (buffer[offset + 1] as number);
					offset += 2;
				} else if (length === 127) {
					if (buffer.byteLength < offset + 8) break;
					const view = new DataView(
						buffer.buffer,
						buffer.byteOffset + offset,
						8,
					);
					const big = view.getBigUint64(0);
					if (big > BigInt(MAX_MESSAGE_BYTES))
						throw new Error("上游 WS 帧过大");
					length = Number(big);
					offset += 8;
				}

				const maskBytes = masked ? 4 : 0;
				if (buffer.byteLength < offset + maskBytes + length) break;

				const mask = masked ? buffer.slice(offset, offset + 4) : undefined;
				offset += maskBytes;
				const data = buffer.slice(offset, offset + length);
				buffer = buffer.slice(offset + length);
				if (mask !== undefined) {
					for (let i = 0; i < data.byteLength; i += 1) {
						data[i] = (data[i] as number) ^ (mask[i % 4] as number);
					}
				}

				if (opcode >= 0x8) {
					// 控制帧不得分片，也不参与消息重组。
					frames.push({ opcode, payload: data });
					continue;
				}
				if (opcode === 0x0) {
					if (fragmentedOpcode === undefined) {
						throw new Error("上游 WS 分片顺序错误：缺少起始帧");
					}
					fragmented.push(data);
					fragmentedBytes += data.byteLength;
					if (fragmentedBytes > MAX_MESSAGE_BYTES) {
						throw new Error("上游 WS 消息过大");
					}
					if (fin) {
						const assembled = finish();
						if (assembled !== undefined) frames.push(assembled);
					}
					continue;
				}
				if (fin) {
					frames.push({ opcode, payload: data });
					continue;
				}
				fragmentedOpcode = opcode;
				fragmented = [data];
				fragmentedBytes = data.byteLength;
			}
			return frames;
		},
	};
}
