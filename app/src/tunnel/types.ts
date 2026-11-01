/**
 * 隧道模块的共享类型。
 *
 * `WebSocketPeer` 刻意收窄成 relay 真正用到的那几个成员，而不是直接引用
 * Nitro/CrossWS 的 `Peer` 类型：注册表与代理逻辑只需要「发消息、关连接」，
 * 收窄后单元测试可以传入一个极简替身，无需伪造整个 CrossWS 对象。
 */

/** relay 侧对一条隧道连接的最小需求。 */
export interface WebSocketPeer {
	/** 发送一帧（字符串为文本帧，Uint8Array 为二进制帧）。 */
	send(data: string | Uint8Array): void;
	/** 关闭连接。 */
	close(code?: number, reason?: string): void;
}

/** 一条 HTTP 流：在响应完成前累积响应帧。 */
export interface HttpStreamRecord {
	readonly kind: "http";
	readonly id: number;
	/** 响应状态码（收到 `res` 帧后填充）。 */
	status: number;
	/** 响应头（收到 `res` 帧后填充）。 */
	headers: Record<string, string>;
	/** 已收到的响应体分片。 */
	readonly chunks: Uint8Array[];
	/** 是否已终结（`done`/`error`）。 */
	settled: boolean;
	/** 创建时刻，用于超时清理。 */
	readonly createdAt: number;
	/** 等待响应完成的回调。 */
	readonly resolve: (value: HttpResponse) => void;
	/** 响应失败时的回调。 */
	readonly reject: (error: Error) => void;
}

/** 一条已升级套接字流：把字节双向透传。 */
export interface SocketStreamRecord {
	readonly kind: "socket";
	readonly id: number;
	/** 是否已终结。 */
	settled: boolean;
	/** 创建时刻，用于超时清理。 */
	readonly createdAt: number;
	/**
	 * 在浏览器套接字绑定之前收到的字节。
	 *
	 * 协商完成（收到 `upgraded`）与浏览器侧套接字就绪之间存在窗口，
	 * 上游在这期间发出的帧必须先缓冲，否则会被丢弃。
	 */
	readonly pending: Uint8Array[];
	/** 上游是否已在绑定前结束（记录原因，绑定后立即收尾）。 */
	closedReason?: string;
	/** 绑定后的写入函数（由代理层在浏览器套接字就绪时设置）。 */
	write?: (bytes: Uint8Array) => void;
	/** 绑定后的收尾函数。 */
	end?: (reason: string) => void;
}

/** 一条流式 HTTP 响应：收到 `res` 帧后把后续数据帧直接推给消费者。 */
export interface StreamingStreamRecord {
	readonly kind: "stream";
	readonly id: number;
	/** 响应状态码（收到 `res` 帧后填充）。 */
	status: number;
	/** 响应头（收到 `res` 帧后填充）。 */
	headers: Record<string, string>;
	/** 是否已终结。 */
	settled: boolean;
	/** 创建时刻，用于超时清理。 */
	readonly createdAt: number;
	/** 数据帧的出口。 */
	readonly controller: ReadableStreamDefaultController<Uint8Array>;
	/** 响应头解析完成时结算。 */
	readonly resolveHeaders: (
		status: number,
		headers: Record<string, string>,
	) => void;
	/** 响应头解析失败时结算。 */
	readonly rejectHeaders: (error: Error) => void;
}

/** 一条逻辑流：普通 HTTP、流式 HTTP 或已升级的套接字。 */
export type StreamRecord =
	| HttpStreamRecord
	| SocketStreamRecord
	| StreamingStreamRecord;

/** 一条 HTTP 流聚合出的响应。 */
export interface HttpResponse {
	readonly status: number;
	readonly headers: Record<string, string>;
	readonly body: Uint8Array;
}
