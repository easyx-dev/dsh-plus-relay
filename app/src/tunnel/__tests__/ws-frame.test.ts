/**
 * WebSocket 帧编解码单测：客户端掩码帧编码、服务端字节流拆帧与分片重组。
 */
import { describe, expect, it } from "vitest";
import {
	createServerFrameDecoder,
	encodeClientFrame,
	WS_OPCODE,
} from "../ws-frame";

/** 造一个服务端帧（服务端不掩码）。 */
function serverFrame(
	opcode: number,
	payload: Uint8Array,
	fin = true,
): Uint8Array {
	const length = payload.byteLength;
	const extra = length < 126 ? 0 : length < 65536 ? 2 : 8;
	const out = new Uint8Array(2 + extra + length);
	out[0] = (fin ? 0x80 : 0) | opcode;
	if (extra === 0) out[1] = length;
	else if (extra === 2) {
		out[1] = 126;
		out[2] = (length >> 8) & 0xff;
		out[3] = length & 0xff;
	} else {
		out[1] = 127;
		new DataView(out.buffer).setBigUint64(2, BigInt(length));
	}
	out.set(payload, 2 + extra);
	return out;
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const decodeText = (bytes: Uint8Array): string =>
	new TextDecoder().decode(bytes);

describe("encodeClientFrame", () => {
	it("短文本帧带 FIN 与掩码位，载荷按掩码异或", () => {
		const mask = new Uint8Array([1, 2, 3, 4]);
		const frame = encodeClientFrame(
			WS_OPCODE.text,
			new TextEncoder().encode("hello"),
			mask,
		);

		expect([...frame.slice(0, 2)]).toEqual([0x81, 0x85]);
		expect([...frame.slice(2, 6)]).toEqual([1, 2, 3, 4]);
		const masked = frame.slice(6);
		const unmasked = masked.map(
			(byte, index) => byte ^ (mask[index % 4] as number),
		);
		expect(decodeText(new Uint8Array(unmasked))).toBe("hello");
	});

	it("126 字节以上用 2 字节长度", () => {
		const payload = new Uint8Array(130).fill(0x61);
		const frame = encodeClientFrame(
			WS_OPCODE.binary,
			payload,
			new Uint8Array(4),
		);
		expect(frame[1]).toBe(0x80 | 126);
		expect(frame[2]).toBe(0);
		expect(frame[3]).toBe(130);
		expect(frame.byteLength).toBe(2 + 2 + 4 + 130);
	});

	it("65536 字节以上用 8 字节长度", () => {
		const payload = new Uint8Array(70_000).fill(0x61);
		const frame = encodeClientFrame(
			WS_OPCODE.binary,
			payload,
			new Uint8Array(4),
		);
		expect(frame[1]).toBe(0x80 | 127);
		expect(new DataView(frame.buffer).getBigUint64(2)).toBe(70_000n);
		expect(frame.byteLength).toBe(2 + 8 + 4 + 70_000);
	});
});

describe("createServerFrameDecoder", () => {
	it("解码单帧文本", () => {
		const frames = createServerFrameDecoder().push(
			serverFrame(WS_OPCODE.text, text("hi")),
		);
		expect(frames).toHaveLength(1);
		expect(frames[0]?.opcode).toBe(WS_OPCODE.text);
		expect(decodeText(frames[0]?.payload ?? new Uint8Array())).toBe("hi");
	});

	it("跨 chunk 的帧在补齐后才产出", () => {
		const decoder = createServerFrameDecoder();
		const frame = serverFrame(WS_OPCODE.text, text("split"));
		expect(decoder.push(frame.slice(0, 3))).toEqual([]);
		const frames = decoder.push(frame.slice(3));
		expect(frames).toHaveLength(1);
		expect(decodeText(frames[0]?.payload ?? new Uint8Array())).toBe("split");
	});

	it("一个 chunk 里的多帧依次产出", () => {
		const decoder = createServerFrameDecoder();
		const merged = new Uint8Array([
			...serverFrame(WS_OPCODE.text, text("a")),
			...serverFrame(WS_OPCODE.text, text("b")),
		]);
		const frames = decoder.push(merged);
		expect(frames.map((f) => decodeText(f.payload))).toEqual(["a", "b"]);
	});

	it("重组分片消息（中间可插入控制帧）", () => {
		const decoder = createServerFrameDecoder();
		const head = decoder.push(serverFrame(WS_OPCODE.text, text("he"), false));
		expect(head).toEqual([]);
		const ping = decoder.push(serverFrame(WS_OPCODE.ping, new Uint8Array()));
		expect(ping.map((f) => f.opcode)).toEqual([WS_OPCODE.ping]);
		const frames = decoder.push(serverFrame(0x0, text("llo"), true));
		expect(frames).toHaveLength(1);
		expect(decodeText(frames[0]?.payload ?? new Uint8Array())).toBe("hello");
	});

	it("解码 126 字节长度的载荷", () => {
		const payload = new Uint8Array(300).fill(7);
		const frames = createServerFrameDecoder().push(
			serverFrame(WS_OPCODE.binary, payload),
		);
		expect(frames[0]?.payload.byteLength).toBe(300);
	});

	it("关闭帧原样产出（含状态码）", () => {
		const payload = new Uint8Array([0x03, 0xea]);
		const frames = createServerFrameDecoder().push(
			serverFrame(WS_OPCODE.close, payload),
		);
		expect(frames[0]?.opcode).toBe(WS_OPCODE.close);
		expect([...(frames[0]?.payload ?? [])]).toEqual([0x03, 0xea]);
	});

	it("服务端带掩码时也能正确解掩码（防御性）", () => {
		const mask = new Uint8Array([9, 8, 7, 6]);
		const payload = text("masked");
		const masked = payload.map(
			(byte, index) => byte ^ (mask[index % 4] as number),
		);
		const frame = new Uint8Array([
			0x81,
			0x80 | payload.byteLength,
			...mask,
			...masked,
		]);
		const frames = createServerFrameDecoder().push(frame);
		expect(decodeText(frames[0]?.payload ?? new Uint8Array())).toBe("masked");
	});
});
