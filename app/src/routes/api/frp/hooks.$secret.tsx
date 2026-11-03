/**
 * frps server plugin 钩子端点：`POST /api/frp/hooks/<secret>?op=<Login|NewProxy|CloseProxy|Ping>`。
 *
 * ## 为什么密钥在路径段而不是请求头
 *
 * frps 的 `httpPlugins` **不支持自定义请求头**（配置结构只有 name/addr/path/ops，
 * 实测发出的头只有 host / user-agent / content-type / x-frp-reqid）。因此共享密钥只能
 * 放进它唯一可控的字段：`path`。
 *
 * 且**不能放在查询串**：实测 frps 直接字符串拼接，`path = "/x?s=1"` 会变成
 * `/x?s=1?op=Login` 这种畸形 URL；路径段则原样保留。
 *
 * ## 为什么这个端点必须自己鉴权
 *
 * **不能因为它「在内部」就免认证**：一旦该端口或路径被反代意外暴露，它就是一个
 * 「匿名可调的策略端点」——外部可以借它探测设备是否存在，或替自己申请代理。
 * 因此两道校验：
 *
 *   ① 直连对端必须来自受信网段（loopback 或私有网段）。真实部署里 frps 与 relay
 *      是**两个容器**，来源是容器网段而非 127.0.0.1；不读 x-forwarded-for，避免伪造
 *   ② 路径段的密钥必须与部署注入的 FRP_HOOK_SECRET 匹配
 *
 * ## 响应约定
 *
 * frps 认 200 + `{reject:true}` 为拒绝、`{reject:false, unchange:true}` 为放行；
 * 非 200 视为失败。这里对**无法解析或未知的 op 一律拒绝**——失败必须朝「不放行」
 * 的方向倒（fail-closed，实测 frps 自身也是这个方向，且钩子异常时 frpc 会被拒登录）。
 */

import { createFileRoute } from "@tanstack/react-router";
import { getRequestIP } from "@tanstack/react-start/server";
import { logger } from "#/shared-services/logger";
import {
	forgetPresence,
	handleLogin,
	handleNewProxy,
	isHookSourceAllowed,
	rememberPresence,
	verifyHookPathSecret,
} from "#/tunnel/frp-hooks.server";
import { apiJson } from "#/utils/api-json";

/** frps 期望的放行响应。 */
function allow(): Response {
	return apiJson({ reject: false, unchange: true });
}

/**
 * frps 期望的拒绝响应。
 *
 * 用 200 + reject 而不是 4xx：frps 据 body 判定策略结果，用 4xx 只会让它把
 * 失败原因吞成一句「plugin error」，操作员看不到具体拒绝理由。
 *
 * @param reason - 展示给 frpc 与操作员的原因。
 * @returns 响应对象。
 */
function reject(reason: string): Response {
	return apiJson({ reject: true, reject_reason: reason });
}

/** 钩子请求体（只取用到的字段）。 */
interface HookBody {
	readonly content?: Record<string, unknown>;
}

/**
 * 从请求路径里取出密钥段。
 *
 * 路径形状固定为 `/api/frp/hooks/<secret>`；多一层或少一层都视为无效。
 *
 * @param pathname - 请求路径。
 * @returns 密钥段，形状不符时 undefined。
 */
function secretFromPath(pathname: string): string | undefined {
	const prefix = "/api/frp/hooks/";
	if (!pathname.startsWith(prefix)) return undefined;
	const rest = pathname.slice(prefix.length);
	if (rest === "" || rest.includes("/")) return undefined;
	return rest;
}

export const Route = createFileRoute("/api/frp/hooks/$secret")({
	server: {
		handlers: {
			POST: async ({ request }) => {
				const url = new URL(request.url);
				const op = url.searchParams.get("op") ?? "";

				// ① 来源必须是 loopback。显式不取 x-forwarded-for：该头可被伪造，
				//    取它等于把「来源是否可信」的判断交给请求方。
				const direct = getRequestIP({ xForwardedFor: false });
				if (!isHookSourceAllowed(direct ?? undefined)) {
					logger.warn({ op, source: direct }, "frp 钩子被拒：来源不可信");
					return apiJson({ error: "forbidden" }, 403);
				}

				// ② 路径段密钥。未配置 FRP_HOOK_SECRET 时全拒（见 verifyHookPathSecret）。
				if (!verifyHookPathSecret(secretFromPath(url.pathname))) {
					logger.warn({ op }, "frp 钩子被拒：路径密钥缺失或不匹配");
					return apiJson({ error: "forbidden" }, 403);
				}

				let body: HookBody;
				try {
					body = (await request.json()) as HookBody;
				} catch {
					return reject("malformed hook body");
				}
				const content = body.content ?? {};

				switch (op) {
					case "Login": {
						const decision = await handleLogin(
							readMetas(content),
							direct ?? undefined,
						);
						return decision.kind === "allow"
							? allow()
							: reject(decision.reason);
					}
					case "NewProxy": {
						const decision = handleNewProxy(content);
						return decision.kind === "allow"
							? allow()
							: reject(decision.reason);
					}
					case "Ping": {
						const metas = readMetas(content);
						if (metas.deviceId !== undefined)
							rememberPresence(metas.deviceId, direct ?? undefined);
						return allow();
					}
					case "CloseProxy": {
						const metas = readMetas(content);
						if (metas.deviceId !== undefined) forgetPresence(metas.deviceId);
						return allow();
					}
					default:
						// 未知 op 不猜测：拒绝，避免 frp 将来新增操作时被默认放行。
						return reject("unsupported hook op: " + op);
				}
			},
			ANY: () => apiJson({ error: "method_not_allowed" }, 405),
		},
	},
});

/**
 * 从钩子 content 里取出 metadatas。
 *
 * `Login` 的 metas 在顶层；带 user 的操作在 `user.metas`。统一在这里收敛，
 * 避免每个分支各写一遍形状判断。
 *
 * @param content - 钩子 content。
 * @returns 设备标识表（缺失时为空对象）。
 */
function readMetas(content: Record<string, unknown>): Record<string, string> {
	const direct = content.metas;
	if (isStringMap(direct)) return direct;
	const user = content.user;
	if (typeof user === "object" && user !== null) {
		const nested = (user as { metas?: unknown }).metas;
		if (isStringMap(nested)) return nested;
	}
	return {};
}

/**
 * 判断一个值是否是字符串表。
 *
 * @param value - 待判断的值。
 * @returns 是否为 `Record<string, string>`。
 */
function isStringMap(value: unknown): value is Record<string, string> {
	if (typeof value !== "object" || value === null) return false;
	return Object.values(value).every((v) => typeof v === "string");
}
