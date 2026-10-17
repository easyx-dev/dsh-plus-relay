/**
 * Host 分类：决定一个请求该走管理端、隧道，还是被拒绝。
 *
 * ## 为什么需要显式分类
 *
 * relay 用一个进程服务两类流量，而 **Nitro 的路由匹配与 Host 无关**。
 * 若不分类，会出现两个真实问题（实测发现）：
 *
 *   1. 任意 Host 都能拿到管理端页面——把域名解析到 relay IP 即可访问管理 UI
 *   2. 未配置 `RELAY_ADMIN_HOST` 时（本地开发），若把所有 Host 都当隧道，
 *      管理端将完全无法访问
 *
 * 因此分类结果是三态而不是布尔：`admin` / `tunnel` / `unknown`。
 * 「注册但离线」与「根本不是本 relay 的域名」是不同的情况，应当给不同响应。
 *
 * ## 与 Cookie 域的关系
 *
 * Cookie 的共享父域策略不在这里：它属于认证 Cookie 的统一口径，
 * 见 `utils/auth-cookie.ts`（避免同一决策两处定义）。
 */

/** 一个 Host 在 relay 中的角色。 */
export type HostRole = "admin" | "tunnel" | "unknown";

/** 去掉 authority 的端口部分。 */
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

/** 读取配置的管理域名（小写、去端口）。 */
export function configuredAdminHost(): string | undefined {
	const raw = process.env.RELAY_ADMIN_HOST?.trim();
	if (raw === undefined || raw === "") return undefined;
	return bareAuthority(raw).toLowerCase();
}

/**
 * 判断一个 Host 的角色。
 *
 * 规则：
 *   - 未配置管理域名 → 全部按管理端处理（本地开发：不做域名分离）
 *   - 等于管理域名 → 管理端
 *   - 其余 → 隧道（是否真的在线由注册表决定）
 *
 * @param host - 请求的 Host 头（可含端口）。
 * @returns 该 Host 的角色。
 */
export function classifyHost(host: string): HostRole {
	const admin = configuredAdminHost();
	if (admin === undefined) return "admin";

	const bare = bareAuthority(host).toLowerCase();
	if (bare === admin) return "admin";
	// 空 Host（HTTP/1.0 之类）无法归入隧道：没有 authority 就没有 cookie 绑定对象。
	if (bare === "") return "unknown";
	return "tunnel";
}
