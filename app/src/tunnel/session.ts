/**
 * 隧道会话：把一个浏览器请求映射到隧道帧，并把响应聚合回来。
 *
 * 一个会话对应插件的一条 WebSocket 连接（即一台设备）。所有逻辑流都在
 * 这条连接上多路复用，因此会话持有流表，并负责：
 *
 *   - 分配流 id 并保证在流结束前不复用（见 dsh-plus/docs/06 §7 ⚠️ 6）
 *   - 把出站方向编码成控制帧/数据帧
 *   - 把入站帧路由回对应的流
 *   - 浏览端断开时发送 `cancel`，让插件释放上游资源
 *   - 超时清理，避免死流永久占位
 *
 * 编码细节全部来自 `./protocol.js`，与插件侧共用同一份定义。
 */

import {
	type ControlFrame,
	type DataKind,
	decodeDataFrame,
	decodeDataFrameJson,
	encodeDataFrame,
	encodeDataFrameJson,
	type Framing,
	isBinaryData,
	PROTOCOL_VERSION,
	parseControlFrame,
	type StreamId,
	type WireHeaders,
} from "./protocol.js";
import type {
	HttpResponse,
	HttpStreamRecord,
	StreamRecord,
	WebSocketPeer,
} from "./types.js";

/** 单条 HTTP 流的完成超时（毫秒）。 */
const HTTP_TIMEOUT_MS = 300_000;

/** 升级协商超时（毫秒）。 */
const UPGRADE_TIMEOUT_MS = 15_000;

/** 会话事件回调。 */
export interface SessionHooks {
	/** 报告诊断信息。 */
	readonly report?: (message: string) => void;
	/** 会话终结时回调（隧道断开）。 */
	readonly onClosed?: (reason: string) => void;
	/**
	 * 插件在 `hello` 里上报了 launch token。
	 *
	 * relay 用它换取 DSH 会话 cookie 并自行持有（浏览器永不接触 DSH 凭据）。
	 * 空串表示插件本机读不到 token，此时 relay 回退到「代理首访」。
	 */
	readonly onToken?: (token: string) => void;
}

/** 一个浏览器请求的发起参数。 */
export interface RequestOptions {
	readonly method: string;
	readonly path: string;
	/** 必须原样透传 `host`：DSH 的 cookie 绑定该 authority。 */
	readonly headers: WireHeaders;
	/** 请求体。 */
	readonly body?: Uint8Array;
	/** 中止信号：触发时向插件发送 `cancel`。 */
	readonly signal?: AbortSignal;
}

/** 一次升级请求的发起参数。 */
export interface UpgradeOptions {
	readonly path: string;
	readonly headers: WireHeaders;
}

/** 升级协商结果。 */
export type UpgradeOutcome =
	| {
			readonly kind: "upgraded";
			readonly streamId: StreamId;
			readonly protocol: string | undefined;
	  }
	| {
			readonly kind: "refused";
			readonly status: number;
			readonly headers: WireHeaders;
	  }
	| { readonly kind: "error"; readonly message: string };

/** 浏览器侧套接字句柄（由代理层提供）。 */
export interface SocketHandlers {
	/** 收到来自插件的字节。 */
	write(bytes: Uint8Array): void;
	/** 上游结束该套接字。 */
	end(reason: string): void;
}

/**
 * 一条隧道上的多路复用会话。
 *
 * 生命周期与插件的连接一致：连接建立时创建，断开时 `dispose`。
 */
export class TunnelSession {
	private readonly streams = new Map<StreamId, StreamRecord>();
	/** 升级协商的等待者，按流 id 索引。 */
	private readonly upgradeWaiters = new Map<
		StreamId,
		(outcome: UpgradeOutcome) => void
	>();
	private nextId = 1;
	private closed = false;
	private framing: Framing | undefined;
	private readonly ready: Promise<Framing>;
	private markReady: ((framing: Framing) => void) | undefined;
	private rejectReady: ((error: Error) => void) | undefined;

	/**
	 * @param peer - 隧道对端。
	 * @param hooks - 诊断与关闭回调。
	 */
	constructor(
		private readonly peer: WebSocketPeer,
		private readonly hooks: SessionHooks = {},
	) {
		this.ready = new Promise<Framing>((resolve, reject) => {
			this.markReady = resolve;
			this.rejectReady = reject;
		});
		// 协商失败不应产生未处理的 rejection；调用方通过 await 感知。
		this.ready.catch(() => {});
	}

	private report(message: string): void {
		this.hooks.report?.(message);
	}

	/** 当前 framing（协商完成前为 undefined）。 */
	get currentFraming(): Framing | undefined {
		return this.framing;
	}

	/** 已终结标志。 */
	get isClosed(): boolean {
		return this.closed;
	}

	/** 当前活跃流数量（诊断用）。 */
	get openStreams(): number {
		return this.streams.size;
	}

	/** 等待 framing 协商完成。 */
	async whenReady(timeoutMs = 10_000): Promise<Framing> {
		const timeout = new Promise<never>((_, reject) => {
			const timer = setTimeout(
				() => reject(new Error("tunnel handshake timed out")),
				timeoutMs,
			);
			timer.unref?.();
		});
		return Promise.race([this.ready, timeout]);
	}

	// -------------------------------------------------------------------------
	// 入站：插件 → relay
	// -------------------------------------------------------------------------

	/**
	 * 处理插件发来的一帧。
	 *
	 * @param text - 文本帧内容；二进制帧时为 undefined。
	 * @param bytes - 二进制帧内容；文本帧时为 undefined。
	 */
	handleInbound(text: string | undefined, bytes: Uint8Array | undefined): void {
		if (this.closed) return;

		if (bytes !== undefined) {
			const frame = decodeDataFrame(bytes);
			if (frame === undefined) {
				this.report("收到畸形的二进制数据帧，已忽略");
				return;
			}
			this.routeData(frame.id, frame.kind, frame.payload);
			return;
		}

		if (text === undefined) return;
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			this.report("收到非 JSON 文本帧，已忽略");
			return;
		}

		// json framing 下数据帧也是文本帧，两类 tag 不相交但都必须尝试：
		// 只调 parseControlFrame 会静默丢掉所有数据帧（docs/06 §7 ⚠️ 6.1）。
		const asData = decodeDataFrameJson(value);
		if (asData !== undefined) {
			this.routeData(asData.id, asData.kind, asData.payload);
			return;
		}

		const frame = parseControlFrame(value);
		if (frame === undefined) {
			this.report("收到无法识别的控制帧，已忽略");
			return;
		}
		this.handleControl(frame);
	}

	private handleControl(frame: ControlFrame): void {
		switch (frame.t) {
			case "hello": {
				if (frame.v !== PROTOCOL_VERSION) {
					this.report(`协议版本不匹配：插件 v${String(frame.v)}`);
					this.sendText(
						JSON.stringify({
							t: "denied",
							reason: "protocol version mismatch",
						}),
					);
					this.dispose("protocol version mismatch");
					return;
				}
				const chosen = pickFraming(frame.framing);
				this.framing = chosen;
				this.markReady?.(chosen);
				// 插件上报的 launch token：relay 据此换取 DSH 会话 cookie 并自行持有。
				this.hooks.onToken?.(frame.token ?? "");
				this.sendText(
					JSON.stringify({
						t: "welcome",
						v: PROTOCOL_VERSION,
						framing: chosen,
					}),
				);
				return;
			}
			case "welcome": {
				// relay 不主动发 hello，正常流程不会走到这里；兼容为直接完成协商。
				if (frame.v !== PROTOCOL_VERSION) {
					this.dispose("protocol version mismatch");
					return;
				}
				this.framing = frame.framing;
				this.markReady?.(frame.framing);
				return;
			}
			case "res": {
				const stream = this.httpStream(frame.id);
				if (stream === undefined) return;
				stream.status = frame.status;
				stream.headers = frame.headers;
				return;
			}
			case "upgraded": {
				if (!this.streams.has(frame.id)) return;
				this.finishUpgrade(frame.id, {
					kind: "upgraded",
					streamId: frame.id,
					protocol: frame.protocol,
				});
				return;
			}
			case "refused": {
				if (!this.streams.has(frame.id)) return;
				this.release(frame.id);
				this.finishUpgrade(frame.id, {
					kind: "refused",
					status: frame.status,
					headers: frame.headers,
				});
				return;
			}
			case "done": {
				const stream = this.streams.get(frame.id);
				if (stream === undefined) return;
				if (stream.kind === "socket") {
					// 上游正常结束：绑定过就收尾，否则记下原因待绑定后处理。
					if (stream.end !== undefined) stream.end("upstream done");
					else stream.closedReason = "upstream done";
					this.release(frame.id);
					return;
				}
				this.settleHttp(stream);
				return;
			}
			case "error": {
				const stream = this.streams.get(frame.id);
				if (stream === undefined) return;
				if (stream.kind === "socket") {
					if (stream.end !== undefined) stream.end(frame.message);
					else stream.closedReason = frame.message;
				} else {
					stream.reject(new Error(frame.message));
				}
				this.release(frame.id);
				return;
			}
			// 出站方向的控制帧不应出现在入站路径上。
			case "req":
			case "end":
			case "cancel":
			case "upgrade":
			case "denied":
				this.report(`收到方向上不合理的 ${frame.t} 帧，已忽略`);
				return;
			default:
				return;
		}
	}

	/** 把数据帧路由到对应的流。 */
	private routeData(id: StreamId, kind: DataKind, payload: Uint8Array): void {
		const stream = this.streams.get(id);
		if (stream === undefined) return;

		if (stream.kind === "socket") {
			if (kind !== "socket") return;
			// 浏览器套接字可能尚未绑定（协商刚完成、升级路由还没接管），
			// 先缓冲，绑定后立即冲刷，否则这几帧会被丢掉。
			if (stream.write === undefined)
				stream.pending.push(new Uint8Array(payload));
			else stream.write(payload);
			return;
		}

		if (kind !== "data") return;
		// 复制一份：payload 可能指向底层缓冲区，聚合后会被复用。
		stream.chunks.push(new Uint8Array(payload));
	}

	/** 取一条 HTTP 流（若该 id 是套接字流则返回 undefined）。 */
	private httpStream(id: StreamId): HttpStreamRecord | undefined {
		const stream = this.streams.get(id);
		return stream?.kind === "http" ? stream : undefined;
	}

	/** 完成一条 HTTP 流。 */
	private settleHttp(stream: HttpStreamRecord): void {
		if (stream.settled) return;
		stream.settled = true;
		this.streams.delete(stream.id);
		stream.resolve({
			status: stream.status,
			headers: stream.headers,
			body: concat(stream.chunks),
		});
	}

	/** 通知升级协商的等待者。 */
	private finishUpgrade(id: StreamId, outcome: UpgradeOutcome): void {
		const waiter = this.upgradeWaiters.get(id);
		if (waiter === undefined) return;
		this.upgradeWaiters.delete(id);
		waiter(outcome);
	}

	// -------------------------------------------------------------------------
	// 出站：relay → 插件
	// -------------------------------------------------------------------------

	/**
	 * 发起一个普通 HTTP 请求。
	 *
	 * @param options - 方法、路径、头与可选的请求体。
	 * @returns 聚合后的响应。
	 */
	async request(options: RequestOptions): Promise<HttpResponse> {
		if (this.closed) throw new Error("隧道会话已关闭");
		const id = this.allocateId();

		const promise = new Promise<HttpResponse>((resolve, reject) => {
			this.streams.set(id, {
				kind: "http",
				id,
				status: 502,
				headers: {},
				chunks: [],
				settled: false,
				createdAt: Date.now(),
				resolve,
				reject,
			});
		});

		this.sendControl({
			t: "req",
			id,
			method: options.method,
			path: options.path,
			headers: options.headers,
		});
		if (options.body !== undefined) this.sendData("body", id, options.body);
		this.sendControl({ t: "end", id });

		const onAbort = (): void => {
			this.sendControl({ t: "cancel", id, reason: "browser aborted" });
			const stream = this.httpStream(id);
			if (stream !== undefined && !stream.settled) {
				stream.settled = true;
				this.streams.delete(id);
				stream.reject(new Error("请求已中止"));
			}
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		try {
			return await this.withTimeout(promise, id);
		} finally {
			options.signal?.removeEventListener("abort", onAbort);
		}
	}

	/**
	 * 发起一次 WebSocket 升级协商。
	 *
	 * 成功后返回流 id；调用方在浏览器套接字就绪后调用 {@link bindSocket}
	 * 完成绑定（那之前上游发的帧会被缓冲）。
	 *
	 * @param options - 路径与握手头。
	 * @returns 协商结果。
	 */
	async upgrade(options: UpgradeOptions): Promise<UpgradeOutcome> {
		if (this.closed) throw new Error("隧道会话已关闭");
		const id = this.allocateId();

		const outcome = new Promise<UpgradeOutcome>((resolve) => {
			this.upgradeWaiters.set(id, resolve);
		});
		this.streams.set(id, {
			kind: "socket",
			id,
			settled: false,
			createdAt: Date.now(),
			pending: [],
		});

		this.sendControl({
			t: "upgrade",
			id,
			path: options.path,
			headers: options.headers,
		});

		const timeout = new Promise<UpgradeOutcome>((resolve) => {
			const timer = setTimeout(() => {
				this.upgradeWaiters.delete(id);
				this.release(id);
				resolve({ kind: "error", message: "升级协商超时" });
			}, UPGRADE_TIMEOUT_MS);
			timer.unref?.();
		});

		return Promise.race([outcome, timeout]);
	}

	/**
	 * 把一条已协商成功的套接字流绑定到浏览器套接字。
	 *
	 * 绑定后立刻冲刷缓冲的帧，并处理「绑定前上游已结束」的情况。
	 *
	 * @param id - `upgrade()` 返回的流 id。
	 * @param handlers - 浏览器侧读写句柄。
	 * @returns 是否绑定成功。
	 */
	bindSocket(id: StreamId, handlers: SocketHandlers): boolean {
		const stream = this.streams.get(id);
		if (stream === undefined || stream.kind !== "socket") return false;

		stream.write = handlers.write;
		stream.end = handlers.end;

		// 冲刷缓冲：绑定前到达的帧按顺序补发。
		for (const chunk of stream.pending.splice(0)) handlers.write(chunk);

		// 绑定前上游就已结束：立即收尾，避免浏览器侧永久等待。
		if (stream.closedReason !== undefined) {
			const reason = stream.closedReason;
			this.release(id);
			handlers.end(reason);
		}
		return true;
	}

	/** 向一个已绑定的套接字流发送字节。 */
	sendSocket(id: StreamId, bytes: Uint8Array): void {
		const stream = this.streams.get(id);
		if (stream === undefined || stream.kind !== "socket" || stream.settled)
			return;
		this.sendData("socket", id, bytes);
	}

	/** 关闭一个套接字流（浏览器侧断开）。 */
	closeSocket(id: StreamId, reason: string): void {
		const stream = this.streams.get(id);
		if (stream === undefined) return;
		this.sendControl({ t: "cancel", id, reason });
		this.release(id);
	}

	// -------------------------------------------------------------------------
	// 生命周期
	// -------------------------------------------------------------------------

	/** 隧道断开：终结所有流。 */
	dispose(reason: string): void {
		if (this.closed) return;
		this.closed = true;
		this.rejectReady?.(new Error(`隧道已关闭：${reason}`));

		for (const [id, stream] of [...this.streams]) {
			this.streams.delete(id);
			stream.settled = true;
			if (stream.kind === "socket") {
				if (stream.end !== undefined) stream.end(reason);
				else stream.closedReason = reason;
			} else {
				stream.reject(new Error(`隧道已关闭：${reason}`));
			}
		}

		for (const [id, resolve] of [...this.upgradeWaiters]) {
			this.upgradeWaiters.delete(id);
			resolve({ kind: "error", message: `隧道已关闭：${reason}` });
		}

		this.hooks.onClosed?.(reason);
	}

	/** 清理超时的流。 */
	sweep(): void {
		const now = Date.now();
		for (const [id, stream] of [...this.streams]) {
			if (stream.kind === "socket" || now - stream.createdAt <= HTTP_TIMEOUT_MS)
				continue;
			stream.settled = true;
			this.streams.delete(id);
			this.report(`流 ${String(id)} 超时，已释放`);
			stream.reject(new Error("流超时"));
		}
	}

	/** 分配一个流 id：始终递增，回绕时跳过仍在使用中的 id。 */
	private allocateId(): StreamId {
		for (let attempt = 0; attempt < 1_000_000; attempt += 1) {
			const candidate = this.nextId;
			this.nextId =
				this.nextId >= Number.MAX_SAFE_INTEGER - 1 ? 1 : this.nextId + 1;
			if (!this.streams.has(candidate)) return candidate;
		}
		throw new Error("隧道：没有可用的流 id");
	}

	/** 为一次等待加超时，并在超时时释放流。 */
	private async withTimeout(
		promise: Promise<HttpResponse>,
		id: StreamId,
	): Promise<HttpResponse> {
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				this.release(id);
				reject(new Error("隧道请求超时"));
			}, HTTP_TIMEOUT_MS);
			timer.unref?.();
		});
		try {
			return await Promise.race([promise, timeout]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}

	/** 释放一条流。 */
	private release(id: StreamId): void {
		const stream = this.streams.get(id);
		if (stream === undefined) return;
		stream.settled = true;
		this.streams.delete(id);
	}

	/** 发送一个控制帧（始终文本）。 */
	private sendControl(frame: ControlFrame): void {
		this.sendText(JSON.stringify(frame));
	}

	/** 按当前 framing 发送一个数据帧。 */
	private sendData(kind: DataKind, id: StreamId, payload: Uint8Array): void {
		// 协商完成前不可能有数据帧；若发生，按二进制发送（插件默认 hybrid）。
		const framing = this.framing ?? "hybrid";
		if (isBinaryData(framing))
			this.peer.send(encodeDataFrame(kind, id, payload));
		else this.peer.send(encodeDataFrameJson(kind, id, payload));
	}

	/** 发送文本帧。 */
	private sendText(text: string): void {
		try {
			this.peer.send(text);
		} catch (error) {
			this.report(
				`发送失败：${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

/** 拼接分片。 */
function concat(chunks: readonly Uint8Array[]): Uint8Array {
	if (chunks.length === 0) return new Uint8Array();
	if (chunks.length === 1) return chunks[0] as Uint8Array;
	const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

/**
 * 从插件提供的候选里选一个本端支持的 framing。
 *
 * 顺序按插件的偏好（它自己排序），relay 只做「是否支持」的过滤。
 *
 * @param offered - 插件提供的候选项。
 * @returns 选定的 framing；无交集时退回 `hybrid`。
 */
function pickFraming(offered: readonly Framing[]): Framing {
	for (const candidate of offered) {
		if (candidate === "hybrid" || candidate === "json") return candidate;
	}
	return "hybrid";
}
