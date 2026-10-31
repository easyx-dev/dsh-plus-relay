/**
 * 路径约定：设备挂载点、设备 ID 解析，以及旧前缀的兼容跳转。
 *
 * ## 为什么不再有「relay 自己的前缀」
 *
 * 早期实现认为 DSH 必须独占根路径（它的 JS 里有绝对 `/api/*`），于是 relay
 * 退到 `/dsh_relay`。实测表明设备流量全部发生在 `/d/<deviceId>/` 下，DSH 页面
 * 依赖相对 `<base href="./">`，relay 的页面与端点直接挂在根上即可。因此现在的
 * 分工只有一条：
 *
 *   - `/d/<deviceId>[/...]` —— 隧道流量（唯一的保留命名空间）
 *   - 其余路径 —— relay 自己的应用（页面、Server Route、插件端点、静态资源）
 *
 * 旧前缀仅作为兼容跳转的来源保留，不再参与分流；再过一个版本即可删除。
 */

/** 去掉 authority 的端口部分（IPv6 字面量：[::1]:3000）。 */
export function bareAuthority(authority: string): string {
	const trimmed = authority.trim();
	if (trimmed.startsWith("[")) {
		const end = trimmed.indexOf("]");
		return end === -1 ? trimmed : trimmed.slice(1, end);
	}
	const colon = trimmed.indexOf(":");
	return colon === -1 ? trimmed : trimmed.slice(0, colon);
}

/** 设备挂载点前缀：`/d`。 */
export const DEVICE_BASE = "/d";

/** 旧版 relay 应用前缀：只用于把存量链接跳回新地址，不再参与分流。 */
export const LEGACY_ADMIN_BASE = "/dsh_relay";

/** 旧前缀跳转的结果。 */
export interface LegacyRedirect {
	/** GET/HEAD 用 301，其余方法用 308（保留方法与请求体）。 */
	readonly status: 301 | 308;
	/** 去掉旧前缀后的站内路径（含查询串）。 */
	readonly location: string;
}

/**
 * 计算旧前缀（`/dsh_relay/...`）到新地址的跳转。
 *
 * @param url - 原始请求 URL。
 * @param method - 请求方法（决定 301 还是 308）。
 * @returns 跳转信息；不是旧前缀时返回 undefined。
 */
export function legacyAdminRedirect(
	url: URL,
	method: string,
): LegacyRedirect | undefined {
	const { pathname } = url;
	if (
		pathname !== LEGACY_ADMIN_BASE &&
		!pathname.startsWith(`${LEGACY_ADMIN_BASE}/`)
	) {
		return undefined;
	}
	// 旧前缀本身映射到根，其下路径去掉前缀后原样保留。
	const rest = pathname.slice(LEGACY_ADMIN_BASE.length) || "/";
	const upper = method.toUpperCase();
	return {
		status: upper === "GET" || upper === "HEAD" ? 301 : 308,
		location: `${rest}${url.search}`,
	};
}

/** 设备 ID 的合法形状：URL 安全、不含分隔符。 */
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** 一个 `/d/<id>/...` 请求的解析结果。 */
export interface DevicePath {
	/** 设备 ID。 */
	readonly deviceId: string;
	/** 剥掉挂载前缀后的路径（**以 `/` 开头**），可直接转发给 DSH。 */
	readonly rest: string;
	/** 原路径是否带尾斜杠（即是否形如 `/d/<id>/`）。 */
	readonly trailingSlash: boolean;
}

/**
 * 解析设备挂载路径 `/d/<deviceId>[/...]`。
 *
 * ## 为什么需要它
 *
 * relay 单域名服务多台目标机，用**路径前缀**区分设备：`/d/<id>/…` 属于
 * `<id>` 那台机器，剥掉前缀后按 origin-root 转发给它的 DSH。DSH 官方即
 * 支持「被挂在剥前缀的反向代理后面」，所以这是受支持的用法而非绕过。
 *
 * ## 严格性
 *
 * ID 只允许 `[A-Za-z0-9_-]`，因此 `/d/a/b` 会被解析为设备 `a`、其余路径 `/b`，
 * 而不会把 `a/b` 当成一个 ID。`/d` 与 `/dfoo` 都不算设备路径（避免前缀误匹配）。
 *
 * @param pathname - 请求路径（不含查询串）。
 * @returns 解析结果；不是设备路径时返回 undefined。
 */
export function parseDevicePath(pathname: string): DevicePath | undefined {
	if (pathname !== DEVICE_BASE && !pathname.startsWith(`${DEVICE_BASE}/`)) {
		return undefined;
	}
	// 去掉 "/d" 与紧随的斜杠，留下 "<id>" 或 "<id>/rest"。
	const remainder = pathname.slice(DEVICE_BASE.length).replace(/^\//u, "");
	if (remainder === "") return undefined;

	const slash = remainder.indexOf("/");
	const deviceId = slash === -1 ? remainder : remainder.slice(0, slash);
	if (deviceId === "" || !DEVICE_ID_PATTERN.test(deviceId)) return undefined;

	// 无斜杠（`/d/<id>`）时 rest 为 "/"，交给调用方决定是否重定向到带斜杠的形式——
	// 必须重定向：DSH 的 HTML 用 `<base href="./">`，文档 URL 不带尾斜杠时
	// 相对资源会解析到上一层。
	const rest = slash === -1 ? "/" : remainder.slice(slash);
	return { deviceId, rest, trailingSlash: slash !== -1 };
}

/**
 * 拼装一台设备的公开挂载前缀。
 *
 * @param deviceId - 设备 ID。
 * @returns 形如 `/d/<id>/` 的路径（**带尾斜杠**）。
 */
export function deviceMount(deviceId: string): string {
	return `${DEVICE_BASE}/${deviceId}/`;
}
