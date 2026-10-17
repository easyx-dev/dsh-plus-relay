/**
 * 隧道相关的 Cookie 与 authority 约定。
 *
 * ## 为什么需要共享父域
 *
 * 浏览器访问的是**隧道域名**（例如 `dev.example.com`），但登录发生在
 * **管理域名**（例如 `relay.example.com`）。若 `admin_token` 只写在管理域名上，
 * 浏览器访问隧道域名时不会带上它，第 ③ 层认证就永远过不了。
 *
 * 因此 relay 的认证 Cookie 必须写到两者的**共同父域**（`.example.com`），
 * 由 `TUNNEL_COOKIE_DOMAIN` 配置。两个域名不同父域时该方案不成立，
 * 必须改用「隧道域名先 302 到管理域名登录再跳回」的流程。
 */

/** 读取共享 Cookie 域；未配置时返回 undefined（Cookie 只对当前 host 有效）。 */
export function tunnelCookieDomain(): string | undefined {
	const raw = process.env.TUNNEL_COOKIE_DOMAIN?.trim();
	if (raw === undefined || raw === "") return undefined;
	// 允许写成 example.com 或 .example.com，统一带前导点。
	return raw.startsWith(".") ? raw : `.${raw}`;
}

/**
 * 判断一个 Host 是否属于隧道流量（而非管理界面）。
 *
 * 判定依据是「该 authority 是否已被某个设备注册」。这里做的是**纯字符串**
 * 层面的候选判断：把管理域名排除掉，其余交给注册表查。
 *
 * @param host - 请求的 Host 头（可含端口）。
 * @returns 是否为隧道候选域名。
 */
export function isTunnelCandidate(host: string): boolean {
	const bare = bareAuthority(host).toLowerCase();
	const admin = process.env.RELAY_ADMIN_HOST?.trim().toLowerCase();
	if (admin !== undefined && admin !== "" && bare === bareAuthority(admin).toLowerCase()) {
		return false;
	}
	return true;
}

/**
 * 去掉 authority 的端口部分。
 *
 * @param authority - `host` 或 `host:port`。
 * @returns 纯 host。
 */
export function bareAuthority(authority: string): string {
	const trimmed = authority.trim();
	// IPv6 字面量：[::1]:3000
	if (trimmed.startsWith("[")) {
		const end = trimmed.indexOf("]");
		return end === -1 ? trimmed : trimmed.slice(1, end);
	}
	const colon = trimmed.indexOf(":");
	return colon === -1 ? trimmed : trimmed.slice(0, colon);
}
