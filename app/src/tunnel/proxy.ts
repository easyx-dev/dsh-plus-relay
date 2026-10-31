/**
 * 浏览器侧代理：把 `dev.example` 上的请求送进隧道。
 *
 * ## 分流依据是 Host，不是路径
 *
 * 隧道流量与管理界面共用一个 relay 进程，但**必须用不同域名**：
 * DSH 前端会生成 `/api/...` 这类绝对路径，挂在路径前缀下会全部 404
 * （见 dsh-plus/docs/06-隧道协议.md §7 ⚠️ 7）。
 *
 * ## 三条硬约束
 *
 * 1. **`Host` 原样转发** —— DSH 的 cookie 绑定 authority，改写即认证断裂
 *    （docs/02 V5 #3）
 * 2. **区分 `Set-Cookie`** —— 插件回传的是多条 cookie 用 `\n` 连接的单个字符串，
 *    必须拆成多条响应头（docs/06 §7 ⚠️ 1）
 * 3. **无隧道时返回 503**，不要挂起 —— 挂起会表现成「一直加载」，掩盖真实原因
 */

import type { WireHeaders } from "./protocol.js";
import { decodeDataFrame, isBinaryData } from "./protocol.js";
import type { TunnelSession, UpgradeOutcome } from "./session.js";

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
		try {
			headers.set(name, value);
		} catch {
			// 非法头名/值（例如被上游塞入控制字符）跳过而不是让整个响应失败。
		}
	}
	return headers;
}

/** 一个浏览器请求经隧道转发后的结果。 */
export interface ProxiedResponse {
	readonly status: number;
	readonly headers: Headers;
	readonly body: Uint8Array;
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
 * 请求体整体读入后再发送：DSH 的上传路由虽然声明 `requestBody: "streaming"`，
 * 但 relay 侧的流式透传需要在中间件里接管原始 socket；当前实现选择先把请求体
 * 收全（上限由 Nitro/Node 决定），换取实现简单且不会半途丢流。
 * 大文件场景的流式优化见 docs/03-实施计划.md 的后续阶段。
 *
 * ## 401 只重试一次（且仅在能拿到新 cookie 时）
 *
 * relay 持有的 DSH cookie 可能过期或被吊销。收到 401 时调用 `options.renewCookie`
 * 拿一份新的，**重发一次**。重试是安全的：DSH 的认证发生在信任栅栏与网关层，
 * 401 意味着请求根本没进业务处理（见 `api-request-trust.ts`，栅栏在路由之前）。
 *
 * 但**绝不循环**：一次请求最多重试一次。若重试仍失败，就把 401 如实回给浏览器
 * ——那说明 token 也失效了（目标机重启且插件尚未重连上报），继续重试只会制造风暴。
 * 请求体在重试前**只读一次**并复用同一份字节，因此不会遇到「流已被消费」。
 *
 * @param session - 目标隧道会话。
 * @param request - 浏览器请求。
 * @param target - 剥前缀后的上游路径与要注入的 DSH cookie。
 * @param signal - 中止信号。
 * @param options - 可选：`renewCookie` 提供 401 后的重换回调。
 * @returns 上游响应（可能来自重试）。
 */
export async function proxyRequest(
	session: TunnelSession,
	request: Request,
	target: ForwardTarget,
	signal: AbortSignal,
	options: { readonly renewCookie?: () => Promise<string | undefined> } = {},
): Promise<ProxiedResponse> {
	const method = request.method.toUpperCase();

	// 请求体只读一次；重试复用同一份内存字节（不是流，可安全重放）。
	let body: Uint8Array | undefined;
	if (method !== "GET" && method !== "HEAD") {
		const buffer = await request.arrayBuffer();
		body = buffer.byteLength === 0 ? undefined : new Uint8Array(buffer);
	}

	const wire = toWireHeaders(request.headers);

	const send = (
		dshCookie: string | undefined,
	): ReturnType<TunnelSession["request"]> =>
		session.request({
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
			...(body === undefined ? {} : { body }),
			signal,
		});

	let response = await send(target.dshCookie);

	// cookie 失效：换一份再试一次。`renewCookie` 返回 undefined 表示无从换取
	// （token 未上报），此时不重试，直接把 401 回给浏览器。
	if (response.status === 401 && options.renewCookie !== undefined) {
		const renewed = await options.renewCookie();
		if (renewed !== undefined && renewed !== target.dshCookie) {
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

	return session.upgrade({ path: target.path, headers });
}

/**
 * 把隧道字节转成 `Response` 可接受的 body。
 *
 * 直接传 `Uint8Array` 在严格类型下不满足 `BodyInit`（其泛型参数可能是
 * `SharedArrayBuffer`）。这里切出一段独立的 `ArrayBuffer`，既满足类型，
 * 也避免把整个底层缓冲暴露给运行时。
 *
 * @param bytes - 隧道聚合出的响应体。
 * @returns 适合作为 `Response` body 的值。
 */
export function toBodyInit(bytes: Uint8Array): ArrayBuffer {
	// 复制而不是 slice 共享缓冲：聚合结果的生命周期由 Response 接管，
	// 不应与隧道内部的缓冲互相影响。
	const out = new ArrayBuffer(bytes.byteLength);
	new Uint8Array(out).set(bytes);
	return out;
}

/**
 * 判断一帧二进制负载是否属于某个已升级的流（供会话侧使用）。
 *
 * @param bytes - 二进制帧负载。
 * @returns 帧的流 id 与类型，或 undefined。
 */
export function peekFrame(
	bytes: Uint8Array,
): { id: number; kind: string } | undefined {
	const frame = decodeDataFrame(bytes);
	if (frame === undefined) return undefined;
	return { id: frame.id, kind: frame.kind };
}

/** 该 framing 下数据帧是否为二进制（供日志与断言）。 */
export { isBinaryData };
