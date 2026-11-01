/**
 * 浏览器侧代理：把 `/d/<id>/…` 上的请求编码成帧送进隧道。
 *
 * ## 分流依据是**路径前缀**，不是 Host
 *
 * relay 单域名服务多台设备：`/d/<deviceId>/` 是隧道流量，其余路径是 relay 自己的
 * 页面与端点（判据见 `./host.ts` 的 `parseDevicePath`）。Host 不再决定角色，
 * 只作为 authority 原样透传给 DSH。
 *
 * ## 三条硬约束
 *
 * 1. **`Host` 原样转发** —— DSH 的 cookie 绑定 authority，改写即认证断裂
 * 2. **`Set-Cookie` 一律剥除** —— DSH 的会话 cookie 属于 relay↔目标机这条会话，
 *    relay 自己持有并注入，浏览器永远拿不到（见 `fromWireHeaders`）
 * 3. **无隧道时返回 503**，不要挂起 —— 挂起会表现成「一直加载」，掩盖真实原因
 *
 * ## 请求体的内存上限
 *
 * 不超过 {@link RETRY_BODY_LIMIT} 的请求体先整体读入内存——那让 401 换 cookie
 * 后的重试可以重放；更大的（DSH 的上传上限是 300 MB）改为边读边发 `body` 帧，
 * 此时**放弃重试**，换来中转进程的内存占用恒定。
 */

import type { WireHeaders } from "./protocol.js";
import type { TunnelSession, UpgradeOutcome } from "./session.js";

/**
 * 请求体在内存里最多缓冲这么多字节；超过就转为流式转发。
 *
 * 取值权衡：常见请求（RPC、表单、小文件）远小于它，因此 401 换 cookie 后的
 * 重试仍然可用；而大文件上传不会把整个 body 攒在内存里（那在 300 MB 上传 +
 * 容器 1 GB 内存上限下是直接的 OOM 路径）。
 */
const RETRY_BODY_LIMIT = 1024 * 1024;

/** 拼接分片。 */
function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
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

/** 一次转发要发送的请求体：要么整体可重放，要么只能流式发一次。 */
interface PreparedBody {
	/** 已完整读入内存的请求体，可安全重放（401 重试依赖它）。 */
	readonly buffered?: Uint8Array;
	/** 超过缓冲上限时的流式请求体，**不可重放**。 */
	readonly stream?: ReadableStream<Uint8Array>;
}

/**
 * 读取请求体：小的一把读完，大的转成流。
 *
 * 超过上限时，已经读出来的前缀作为新流的第一块交出去，剩下部分原位续读，
 * 因此中转进程的内存占用封顶在 {@link RETRY_BODY_LIMIT}。
 *
 * @param request - 浏览器请求。
 * @returns 准备结果；没有请求体时 undefined。
 */
async function prepareBody(
	request: Request,
): Promise<PreparedBody | undefined> {
	const body = request.body;
	if (body === null) return undefined;

	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			const buffered = concatBytes(chunks);
			return buffered.byteLength === 0 ? undefined : { buffered };
		}
		chunks.push(value);
		total += value.byteLength;
		if (total > RETRY_BODY_LIMIT) {
			const head = concatBytes(chunks);
			return {
				stream: new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(head);
					},
					async pull(controller) {
						const next = await reader.read();
						if (next.done) controller.close();
						else controller.enqueue(next.value);
					},
					cancel(reason) {
						void reader.cancel(reason);
					},
				}),
			};
		}
	}
}

/** 响应侧的逐跳头（与请求侧同样不能透传）。 */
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

/** 逐跳头：不应在转发时携带。 */
const HOP_BY_HOP = new Set([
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
 * 把浏览器的 `Request` 头转成隧道用的头表。
 *
 * 保留 `host`（认证依赖它），丢弃逐跳头。
 *
 * @param headers - 浏览器请求头。
 * @returns 隧道头表。
 */
export function toWireHeaders(headers: Headers): WireHeaders {
	const out: WireHeaders = {};
	for (const [name, value] of headers.entries()) {
		const lower = name.toLowerCase();
		if (HOP_BY_HOP.has(lower)) continue;
		out[lower] = value;
	}
	return out;
}

/**
 * 把隧道回传的头表转成 `Response` 用的 `Headers`。
 *
 * ## `Set-Cookie` 必须丢弃
 *
 * DSH 的会话 cookie 属于 **relay ↔ 目标机** 这条会话，由 relay 自己持有并注入，
 * 浏览器只与 relay 认证。把上游 cookie 透给浏览器会立刻撞上「同名互相覆盖」：
 * DSH 的 cookie 名只哈希 authority，同一域名下所有设备同名。
 *
 * 因此这里**过滤掉所有 `set-cookie`**（含非 `dsh-auth-*` 的），只保留业务头。
 * 若将来确有需要透传的 cookie，应按名字白名单放行，而不是整体放行。
 *
 * @param wire - 隧道回传的头表。
 * @returns 响应头（已剥除 cookie）。
 */
export function fromWireHeaders(wire: WireHeaders): Headers {
	const headers = new Headers();
	for (const [name, value] of Object.entries(wire)) {
		if (name === "set-cookie") continue;
		// 响应侧同样要剥逐跳头：流式响应由 relay 自己决定分块方式，
		// 透传上游的 transfer-encoding 会让 Node 适配器拒绝或重复分块。
		if (RESPONSE_HOP_BY_HOP.has(name)) continue;
		try {
			headers.set(name, value);
		} catch {
			// 非法头名/值（例如被上游塞入控制字符）跳过而不是让整个响应失败。
		}
	}
	return headers;
}

/** 一次转发的目标描述。 */
export interface ForwardTarget {
	/** 剥掉挂载前缀后、以 `/` 开头的上游路径（含查询串）。 */
	readonly path: string;
	/** relay 持有的 DSH 会话 cookie（`name=value`），没有时省略。 */
	readonly dshCookie?: string;
}

/**
 * 剥掉设备挂载前缀，并把 relay 持有的 DSH cookie 注入头表。
 *
 * @param wire - 已转换的浏览器头表（会被就地修改）。
 * @param target - 上游路径与要注入的 cookie。
 * @returns 可直接用于隧道请求的头表。
 */
export function injectSession(
	wire: WireHeaders,
	target: ForwardTarget,
): WireHeaders {
	if (target.dshCookie === undefined) {
		// 没有 relay 侧会话时，不能把浏览器可能带来的同名 cookie 透上去——
		// 那会让 DSH 用一份 relay 无法管理的凭据做认证。
		delete wire["cookie"];
		return wire;
	}
	wire["cookie"] = target.dshCookie;
	return wire;
}

/**
 * 经隧道转发一个普通 HTTP 请求。
 *
 * 请求体分两条路（见 {@link prepareBody}）：不超过 {@link RETRY_BODY_LIMIT} 的整段
 * 读入内存，换取「401 后可以重放」；更大的（DSH 上传上限 300 MB）边读边发
 * `body` 帧，中转进程的内存占用与之无关，但**放弃重试**。
 *
 * ## 401 只重试一次（且仅在能拿到新 cookie 时）
 *
 * relay 持有的 DSH cookie 可能过期或被吊销。收到 401 时调用 `options.renewCookie`
 * 拿一份新的，**重发一次**。重试是安全的：DSH 的认证发生在信任栅栏与网关层，
 * 401 意味着请求根本没进业务处理（见 `api-request-trust.ts`，栅栏在路由之前）。
 *
 * 但**绝不循环**：一次请求最多重试一次。若重试仍失败，就把 401 如实回给浏览器
 * ——那说明 token 也失效了（目标机重启且插件尚未重连上报），继续重试只会制造风暴。
 * 整段缓冲的请求体在重试时复用同一份字节，因此不会遇到「流已被消费」；
 * 流式请求体则不重试（已发出去的部分不可能收回）。
 *
 * @param session - 目标隧道会话。
 * @param request - 浏览器请求。
 * @param target - 剥前缀后的上游路径与要注入的 DSH cookie。
 * @param signal - 中止信号。
 * @param options - 可选：`renewCookie` 提供 401 后的重换回调。
 * @returns 上游响应（可能来自重试）。
 */
/** 一次流式转发的结果：响应头已就绪，响应体边走边读。 */
export interface ProxiedStream {
	readonly status: number;
	readonly headers: Headers;
	readonly body: ReadableStream<Uint8Array>;
}

/**
 * 经隧道流式转发一个普通 HTTP 请求。
 *
 * **不等响应体**：收到上游响应头就返回，
 * 后续数据边到边推。SSE（`/plugins/events`）与终端输出都属于这种长响应，
 * 旧的全量缓冲实现会让浏览器在 300 秒内拿不到任何字节。
 *
 * 401 的换 cookie 重试只发生在响应头阶段：一旦把流交给调用方，就不能再重放。
 *
 * @param session - 目标隧道会话。
 * @param request - 浏览器请求。
 * @param target - 剥前缀后的上游路径与要注入的 DSH cookie。
 * @param signal - 中止信号。
 * @param options - 可选：`renewCookie` 提供 401 后的重换回调。
 * @returns 状态码、响应头与响应体流。
 */
export async function proxyRequestStream(
	session: TunnelSession,
	request: Request,
	target: ForwardTarget,
	signal: AbortSignal,
	options: { readonly renewCookie?: () => Promise<string | undefined> } = {},
): Promise<ProxiedStream> {
	const method = request.method.toUpperCase();

	// 小请求体整段读入（可重放），大的转成流（内存有界、不可重放）。
	const prepared =
		method === "GET" || method === "HEAD"
			? undefined
			: await prepareBody(request);
	/** 只有整段请求体都在内存里时，401 之后重发才安全。 */
	const replayable = prepared?.stream === undefined;

	const wire = toWireHeaders(request.headers);

	const send = (
		dshCookie: string | undefined,
	): ReturnType<TunnelSession["stream"]> =>
		session.stream({
			method,
			// 只转发**剥掉挂载前缀后**的路径与查询串；authority 由 `Host` 头承载，
			// DSH 用它做 cookie 绑定与信任栅栏判断。
			path: target.path,
			headers: injectSession(
				{ ...wire },
				{
					path: target.path,
					...(dshCookie === undefined ? {} : { dshCookie }),
				},
			),
			...(prepared?.buffered === undefined ? {} : { body: prepared.buffered }),
			...(prepared?.stream === undefined
				? {}
				: { bodyStream: prepared.stream }),
			signal,
		});

	let response = await send(target.dshCookie);

	// cookie 失效：换一份再试一次。`renewCookie` 返回 undefined 表示无从换取
	// （token 未上报），此时不重试，直接把 401 回给浏览器。
	// 流式请求体已经发出去一半，无法重放，因此这种情况下也不重试。
	if (
		response.status === 401 &&
		options.renewCookie !== undefined &&
		replayable
	) {
		const renewed = await options.renewCookie();
		if (renewed !== undefined && renewed !== target.dshCookie) {
			// 丢弃第一次的响应体：取消会向插件发 cancel，释放上游流。
			await response.body.cancel().catch(() => {});
			response = await send(renewed);
		}
	}

	return {
		status: response.status,
		headers: fromWireHeaders(response.headers),
		body: response.body,
	};
}

/**
 * 经隧道转发一次 WebSocket 升级协商。
 *
 * 这是 GUI 能否工作的关键：`/api/remote.mux` 不通则界面永远停在「连接中」。
 *
 * 注意本函数只完成**协商**：成功后返回流 id，调用方在浏览器套接字就绪后
 * 必须调用 `session.bindSocket(id, handlers)` 完成绑定（那之前上游的帧会被
 * 缓冲在会话里，不会丢）。
 *
 * @param session - 目标隧道会话。
 * @param request - 浏览器的升级请求。
 * @param target - 剥前缀后的上游路径与要注入的 DSH cookie。
 * @returns 协商结果。
 */
export async function proxyUpgrade(
	session: TunnelSession,
	request: Request,
	target: ForwardTarget,
): Promise<UpgradeOutcome> {
	const headers = injectSession(toWireHeaders(request.headers), target);
	// 升级必须保留这两个头及其它握手头（Sec-WebSocket-*）。
	headers.connection = "Upgrade";
	headers.upgrade = "websocket";
	// 不带上压缩协商：插件按**原始字节**转发已升级套接字，没有解压能力；
	// 若上游答应 permessage-deflate，帧解析出来的载荷会是压缩数据。
	delete headers["sec-websocket-extensions"];

	return session.upgrade({ path: target.path, headers });
}
