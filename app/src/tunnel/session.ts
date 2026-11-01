/**
 * 隧道会话：把一个浏览器请求映射到隧道帧，并把响应聚合回来。
 *
 * 一个会话对应插件的一条 WebSocket 连接（即一台设备）。所有逻辑流都在
 * 这条连接上多路复用，因此会话持有流表，并负责：
 *
 *   - 分配流 id 并保证在流结束前不复用（见插件仓 dsh-plus-plugin/docs/06-隧道协议.md §7 ⚠️ 6）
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
	StreamingStreamRecord,
	StreamRecord,
	WebSocketPeer,
} from "./types.js";

/** 单条 HTTP 流的完成超时（毫秒）。 */
const HTTP_TIMEOUT_MS = 300_000;

/** 升级协商超时（毫秒）。 */
const UPGRADE_TIMEOUT_MS = 15_000;

/** 响应体队列的高水位：这是「上游可以继续推」的余量，不是硬上限。 */
const STREAM_HIGH_WATER_MARK = 8 * 1024 * 1024;

/**
 * 消费者（浏览器）落后多少字节就放弃这条流。
 *
 * 没有这个上限时，「快上游 + 慢浏览器」（大文件下载、持续输出的长连接）
 * 会把整段响应无限攒在 relay 进程里。宁可让这条流以明确错误结束，
 * 也不要把容器内存打满——那会连带影响所有设备。
 */
const STREAM_BACKLOG_LIMIT = 32 * 1024 * 1024;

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
	/** 请求体（整体，可重放）。 */
	readonly body?: Uint8Array;
	/**
	 * 流式请求体：与 {@link body} 二选一。
	 *
	 * 大上传走这里——边读边发 body 帧，中转进程不再把整个请求体攒在内存里。
	 * 代价是这条请求**不可重放**（401 重试会被调用方跳过）。
	 */
	readonly bodyStream?: ReadableStream<Uint8Array>;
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

/** 一次流式 HTTP 请求的结果：响应头已就绪，响应体边走边读。 */
export interface StreamingResponse {
	readonly status: number;
	readonly headers: Record<string, string>;
	readonly body: ReadableStream<Uint8Array>;
}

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

	/**
	 * @param peer - 隧道对端。
	 * @param hooks - 诊断与关闭回调。
	 */
	constructor(
		private readonly peer: WebSocketPeer,
		private readonly hooks: SessionHooks = {},
	) {}

	private report(message: string): void {
		this.hooks.report?.(message);
	}

	/** 已终结标志。 */
	get isClosed(): boolean {
		return this.closed;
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
				return;
			}
			case "res": {
				const record = this.streams.get(frame.id);
				if (record === undefined) return;
				if (record.kind === "stream") {
					record.status = frame.status;
					record.headers = frame.headers;
					record.resolveHeaders(frame.status, frame.headers);
					return;
				}
				if (record.kind !== "http") return;
				record.status = frame.status;
				record.headers = frame.headers;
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
					if (stream.end !== undefined) {
						stream.end("upstream done");
						this.release(frame.id);
					} else {
						this.deferEnd(frame.id, "upstream done");
					}
					return;
				}
				if (stream.kind === "stream") {
					this.settleStream(stream);
					return;
				}
				this.settleHttp(stream);
				return;
			}
			case "error": {
				const stream = this.streams.get(frame.id);
				if (stream === undefined) return;
				if (stream.kind === "socket") {
					if (stream.end !== undefined) {
						stream.end(frame.message);
						this.release(frame.id);
					} else {
						this.deferEnd(frame.id, frame.message);
					}
					return;
				}
				if (stream.kind === "stream") {
					const error = new Error(frame.message);
					stream.settled = true;
					this.streams.delete(frame.id);
					stream.rejectHeaders(error);
					try {
						stream.controller.error(error);
					} catch {
						// 消费者可能已经取消。
					}
					return;
				}
				stream.reject(new Error(frame.message));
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

		if (stream.kind === "stream") {
			if (kind !== "data") return;
			// 反压：这个流按**字节**计高水位，desiredSize 转负说明消费者落后。
			// 落后超过上限就中断这条流——宁可让它明确失败，也不要无限攒在内存里，
			// 那会连带打掉容器里的所有设备。
			const desired = stream.controller.desiredSize;
			if (desired !== null && -desired > STREAM_BACKLOG_LIMIT) {
				const error = new Error(
					"响应体在 relay 侧积压过多（接收方过慢），已中断这条流",
				);
				this.report(error.message);
				this.sendControl({ t: "cancel", id, reason: "relay backlog" });
				stream.settled = true;
				this.streams.delete(id);
				try {
					stream.controller.error(error);
				} catch {
					// 消费者可能已经取消。
				}
				return;
			}
			try {
				stream.controller.enqueue(new Uint8Array(payload));
			} catch {
				// 消费者已取消：释放流，避免继续占用 id。
				this.release(id);
			}
			return;
		}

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

	/** 完成一条流式 HTTP 响应（上游正常结束）。 */
	private settleStream(stream: StreamingStreamRecord): void {
		if (stream.settled) return;
		stream.settled = true;
		this.streams.delete(stream.id);
		try {
			stream.controller.close();
		} catch {
			// 消费者可能已经取消。
		}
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
	 * 发起一个流式 HTTP 请求。
	 *
	 * 与 {@link request} 的区别：收到 `res` 帧就返回（响应头先给浏览器），
	 * 后续 `data` 帧直接推进响应体。SSE、终端输出这类长连接只能走这里，
	 * 否则浏览器要等到 `done` 才拿到第一个字节。
	 *
	 * @param options - 方法、路径、头与可选的请求体。
	 * @returns 状态码、响应头与响应体流。
	 */
	async stream(options: RequestOptions): Promise<StreamingResponse> {
		if (this.closed) throw new Error("隧道会话已关闭");
		const id = this.allocateId();

		let controller!: ReadableStreamDefaultController<Uint8Array>;
		let resolveHeaders!: (
			status: number,
			headers: Record<string, string>,
		) => void;
		let rejectHeaders!: (error: Error) => void;
		const headers = new Promise<{
			status: number;
			headers: Record<string, string>;
		}>((resolve, reject) => {
			resolveHeaders = (status, value) => resolve({ status, headers: value });
			rejectHeaders = reject;
		});
		// 消费者可能在响应头到达前就取消；避免未处理的 rejection。
		headers.catch(() => {});

		const body = new ReadableStream<Uint8Array>(
			{
				start: (streamController) => {
					controller = streamController;
				},
				cancel: () => {
					this.sendControl({ t: "cancel", id, reason: "browser aborted" });
					this.release(id);
				},
			},
			// 按**字节**计高水位：默认策略按分片数计，一个 1 KB 的分片和一个 8 MB 的
			// 分片同样算 1，量不出真实积压，反压上限也就无从判断。
			new ByteLengthQueuingStrategy({ highWaterMark: STREAM_HIGH_WATER_MARK }),
		);

		const record: StreamingStreamRecord = {
			kind: "stream",
			id,
			status: 502,
			headers: {},
			settled: false,
			createdAt: Date.now(),
			controller,
			resolveHeaders: (status, value) => resolveHeaders(status, value),
			rejectHeaders: (error) => rejectHeaders(error),
		};
		this.streams.set(id, record);

		this.sendControl({
			t: "req",
			id,
			method: options.method,
			path: options.path,
			headers: options.headers,
		});
		this.pumpRequestBody(id, options);

		const onAbort = (): void => {
			this.sendControl({ t: "cancel", id, reason: "browser aborted" });
			const current = this.streams.get(id);
			if (current?.kind === "stream" && !current.settled) {
				current.settled = true;
				this.streams.delete(id);
				current.rejectHeaders(new Error("请求已中止"));
				try {
					current.controller.error(new Error("请求已中止"));
				} catch {
					// 已取消。
				}
			}
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		try {
			const info = await this.withTimeout(headers, id);
			return { status: info.status, headers: info.headers, body };
		} catch (error) {
			options.signal?.removeEventListener("abort", onAbort);
			this.sendControl({ t: "cancel", id, reason: "client failed" });
			try {
				controller.error(error);
			} catch {
				// 已取消。
			}
			throw error;
		}
	}

	/**
	 * 发送请求体（整体或流式），完成后发 `end` 帧。
	 *
	 * 顺序不能颠倒：插件以 `end` 帧触发上游请求。流式请求体**边读边发**，
	 * 中转进程的内存占用与请求体大小无关（见 `RequestOptions.bodyStream`）。
	 *
	 * @param id - 流 id。
	 * @param options - 请求参数。
	 */
	private pumpRequestBody(id: StreamId, options: RequestOptions): void {
		if (options.body !== undefined) {
			this.sendData("body", id, options.body);
			this.sendControl({ t: "end", id });
			return;
		}
		const bodyStream = options.bodyStream;
		if (bodyStream === undefined) {
			this.sendControl({ t: "end", id });
			return;
		}

		const reader = bodyStream.getReader();
		void (async () => {
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					// 流已被释放（浏览器取消、超时）：停止读取，别再把字节推进隧道。
					if (!this.streams.has(id)) {
						void reader.cancel("stream released");
						return;
					}
					this.sendData("body", id, value);
				}
				this.sendControl({ t: "end", id });
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				this.report(`读取请求体失败：${reason}`);
				// 必须连等待响应头的那个 Promise 一起拒绝：否则调用方会一直挂在
				// `stream()` 上，直到 5 分钟超时才报错。
				this.abortStream(id, new Error(`请求体读取失败：${reason}`));
			} finally {
				reader.releaseLock();
			}
		})();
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

		// 协商成功与超时必须互斥，且**成功之后必须撤掉定时器**：
		// 定时器到点会 release(id)，而成功的套接字流仍挂在这个 id 上——
		// 不撤的话，每条 mux 都会在建立 15 秒后被从流表里删掉，
		// 双向数据随后被静默丢弃（且浏览器关闭不再通知插件释放上游）。
		let settled = false;
		let settleTimeout: (() => void) | undefined;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			this.upgradeWaiters.delete(id);
			this.release(id);
			settleTimeout?.();
		}, UPGRADE_TIMEOUT_MS);
		timer.unref?.();

		const timeout = new Promise<UpgradeOutcome>((resolve) => {
			settleTimeout = () => {
				resolve({ kind: "error", message: "升级协商超时" });
			};
		});

		try {
			return await Promise.race([outcome, timeout]);
		} finally {
			settled = true;
			clearTimeout(timer);
		}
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

		for (const [id, stream] of [...this.streams]) {
			this.streams.delete(id);
			stream.settled = true;
			if (stream.kind === "socket") {
				if (stream.end !== undefined) stream.end(reason);
				else stream.closedReason = reason;
			} else if (stream.kind === "stream") {
				const error = new Error(`隧道已关闭：${reason}`);
				stream.rejectHeaders(error);
				try {
					stream.controller.error(error);
				} catch {
					// 消费者可能已经取消。
				}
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
	private async withTimeout<T>(promise: Promise<T>, id: StreamId): Promise<T> {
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

	/**
	 * 上游在浏览器套接字绑定之前就结束了。
	 *
	 * 此时**不能**删记录：`pending` 里可能还压着绑定前到达的字节，
	 * 绑定后要按序补发并立刻收尾（否则浏览器侧只能看到一个 1011）。
	 * 而如果浏览器始终没打开套接字，这条残留记录就得靠一个兜底定时器回收，
	 * 否则每出现一次这种情况就泄漏一条流。
	 *
	 * @param id - 流 id。
	 * @param reason - 上游结束的原因。
	 */
	private deferEnd(id: StreamId, reason: string): void {
		const stream = this.streams.get(id);
		if (stream?.kind !== "socket") return;
		stream.closedReason = reason;
		const timer = setTimeout(() => {
			const current = this.streams.get(id);
			if (current === stream && current.write === undefined) this.release(id);
		}, UPGRADE_TIMEOUT_MS);
		timer.unref?.();
	}

	/**
	 * 中止一条流式请求：拒绝等待中的响应头，并终结响应体。
	 *
	 * @param id - 流 id。
	 * @param error - 抛给调用方的错误。
	 */
	private abortStream(id: StreamId, error: Error): void {
		const current = this.streams.get(id);
		if (current === undefined) return;
		this.sendControl({ t: "cancel", id, reason: error.message });
		if (current.kind !== "stream") {
			this.release(id);
			return;
		}
		if (current.settled) return;
		current.settled = true;
		this.streams.delete(id);
		current.rejectHeaders(error);
		try {
			current.controller.error(error);
		} catch {
			// 消费者可能已经取消。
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
