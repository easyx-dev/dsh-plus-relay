/**
 * 进程级限流器单例（shared-services）。
 *
 * 具体数值是按本项目的部署形态定的：单人运维、管理端是整个系统的唯一闸门、
 * 登录一次要跑一次 bcrypt（cost 12，约 100ms）。因此：
 *
 *   - 登录失败按「账号」和「IP」双维度退避，挡住定向爆破；
 *   - 登录请求本身按 IP 限速，避免有人拿 bcrypt 当 CPU 放大器；
 *   - 设备码申请/轮询按 IP 限速，另加一道进程级总闸门——
 *     `X-Forwarded-For` 可以伪造，只有总闸门是攻击者改不了的。
 *
 * 状态挂在 `globalThis`：Nitro 在 dev 下会重载模块，而计数应当跨模块实例存活
 * （与隧道注册表同一处理方式）。
 */

import { FailureLimiter, WindowLimiter } from "./limiter";

/** 全部限流器。 */
export interface RateLimiters {
	/** 登录失败退避（键：`user:<用户名>` / `ip:<地址>`）。 */
	readonly loginFailures: FailureLimiter;
	/** 登录请求速率（键：`ip:<地址>`）。 */
	readonly loginBurst: WindowLimiter;
	/** 设备码申请速率（键：`start:<地址>`）。写库路径，配额最紧。 */
	readonly bindStarts: WindowLimiter;
	/** 设备码轮询速率（键：`poll:<地址>`）。插件是 2 秒一次，配额必须放得开。 */
	readonly bindPolls: WindowLimiter;
	/** 设备码端点的进程级总闸门（键固定为 `all`）。 */
	readonly bindGlobal: WindowLimiter;
}

const STATE_KEY = Symbol.for("dsh-plus-relay.rateLimiters");

/**
 * 取进程级限流器。
 *
 * @returns 五个共享实例。
 */
export function rateLimiters(): RateLimiters {
	const holder = globalThis as unknown as Record<
		symbol,
		RateLimiters | undefined
	>;
	holder[STATE_KEY] ??= {
		loginFailures: new FailureLimiter({
			threshold: 5,
			baseBlockMs: 30_000,
			maxBlockMs: 15 * 60_000,
			resetAfterMs: 30 * 60_000,
		}),
		loginBurst: new WindowLimiter({ limit: 30, windowMs: 10 * 60_000 }),
		// 一次绑定只该申请一两个码，20 次/10 分钟已经非常宽松。
		bindStarts: new WindowLimiter({ limit: 20, windowMs: 10 * 60_000 }),
		// 面板侧是 2 秒一次轮询、最长等 10 分钟（最多约 300 次），这里留一倍余量。
		bindPolls: new WindowLimiter({ limit: 600, windowMs: 10 * 60_000 }),
		// 进程级兜底：按 IP 的那层能靠伪造 XFF 绕过，这一层不能。
		bindGlobal: new WindowLimiter({ limit: 1_200, windowMs: 60_000 }),
	};
	return holder[STATE_KEY];
}

/**
 * 把毫秒换算成给用户看的秒数（向上取整，至少 1 秒）。
 *
 * @param ms - 剩余等待时长。
 * @returns 秒数。
 */
export function retryAfterSeconds(ms: number): number {
	return Math.max(1, Math.ceil(ms / 1_000));
}

/**
 * 清空全部限流状态（测试与本地排障用）。
 */
export function resetRateLimiters(): void {
	const limiters = rateLimiters();
	limiters.loginFailures.clear();
	limiters.loginBurst.clear();
	limiters.bindStarts.clear();
	limiters.bindPolls.clear();
	limiters.bindGlobal.clear();
}
