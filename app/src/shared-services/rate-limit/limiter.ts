/**
 * 进程内的两种限流器：固定窗口计数（防刷）与连续失败退避（防爆破）。
 *
 * ## 为什么放在进程内存里
 *
 * 本项目是**单实例**部署（SQLite 单文件、无共享缓存），把计数放内存既够用，
 * 也避免为「登录失败了几次」去写库——那反而会变成攻击者可以放大的写路径。
 * 代价是进程重启后计数清零：对暴力破解只是"攻击者运气好一次"，
 * 对正常用户则是"重启即解锁"，都可以接受。
 *
 * ## 为什么密钥由调用方给
 *
 * 账号维度的键（用户名）挡不住换账号喷洒，IP 维度的键挡不住换 IP；
 * 两者都要，而"哪种组合算一次尝试"属于业务判断，因此这里只做计数，
 * 由调用方决定键的组成。
 *
 * ## 内存上限
 *
 * 键来自请求方（用户名、IP），不设上限就是一条内存耗尽路径。所有实现都带
 * `maxKeys`，超限时按插入顺序淘汰最旧的键（Map 保序，够用且无额外结构）。
 */

/** 固定窗口计数的构造参数。 */
export interface WindowLimiterOptions {
	/** 窗口内允许的次数。 */
	readonly limit: number;
	/** 窗口长度（毫秒）。 */
	readonly windowMs: number;
	/** 键数量上限，超出后淘汰最旧的键。 */
	readonly maxKeys?: number;
}

/** 一次窗口计数的判定结果。 */
export interface WindowVerdict {
	/** 是否放行。 */
	readonly allowed: boolean;
	/** 被拒时建议等待的毫秒数；放行时为 0。 */
	readonly retryAfterMs: number;
	/** 本窗口内还剩多少次。 */
	readonly remaining: number;
}

/** 连续失败退避的构造参数。 */
export interface FailureLimiterOptions {
	/** 连续失败多少次后开始封锁。 */
	readonly threshold: number;
	/** 第一次封锁的时长（毫秒）。 */
	readonly baseBlockMs: number;
	/** 封锁时长的上限（毫秒）。 */
	readonly maxBlockMs: number;
	/** 多久没有新的失败就清零（毫秒）。 */
	readonly resetAfterMs: number;
	/** 键数量上限。 */
	readonly maxKeys?: number;
}

/** 一次失败计数的判定结果。 */
export interface FailureVerdict {
	/** 当前是否处于封锁中。 */
	readonly blocked: boolean;
	/** 距离解封还有多少毫秒；未封锁时为 0。 */
	readonly retryAfterMs: number;
}

/** 各实现的默认键上限。 */
const DEFAULT_MAX_KEYS = 5_000;

/** 超限时淘汰最旧的键。 */
function evictIfNeeded(map: Map<string, unknown>, maxKeys: number): void {
	while (map.size > maxKeys) {
		const oldest = map.keys().next();
		if (oldest.done === true) return;
		map.delete(oldest.value);
	}
}

/** 固定窗口计数器：`limit` 次 / `windowMs`，窗口结束后自动归零。 */
export class WindowLimiter {
	private readonly hits = new Map<
		string,
		{ count: number; windowStart: number }
	>();
	private readonly limit: number;
	private readonly windowMs: number;
	private readonly maxKeys: number;

	constructor(options: WindowLimiterOptions) {
		this.limit = options.limit;
		this.windowMs = options.windowMs;
		this.maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
	}

	/**
	 * 记一次请求并返回判定结果。
	 *
	 * @param key - 计数维度（如 `start:1.2.3.4`）。
	 * @param now - 当前时刻，测试可注入。
	 * @returns 是否放行、需要等待多久、剩余次数。
	 */
	consume(key: string, now: number = Date.now()): WindowVerdict {
		const existing = this.hits.get(key);
		const expired =
			existing === undefined || now - existing.windowStart >= this.windowMs;

		const count = expired ? 1 : existing.count + 1;
		const windowStart = expired ? now : existing.windowStart;
		this.hits.set(key, { count, windowStart });
		evictIfNeeded(this.hits, this.maxKeys);

		if (count > this.limit) {
			return {
				allowed: false,
				retryAfterMs: Math.max(0, windowStart + this.windowMs - now),
				remaining: 0,
			};
		}
		return { allowed: true, retryAfterMs: 0, remaining: this.limit - count };
	}

	/** 清掉一个键（例如该 IP 已经通过认证）。 */
	reset(key: string): void {
		this.hits.delete(key);
	}

	/** 清空全部计数（测试与排障用）。 */
	clear(): void {
		this.hits.clear();
	}

	/** 当前跟踪的键数量。 */
	get size(): number {
		return this.hits.size;
	}
}

/** 连续失败退避：超过阈值后按次数指数延长封锁时长。 */
export class FailureLimiter {
	private readonly entries = new Map<
		string,
		{ failures: number; blockedUntil: number; lastFailureAt: number }
	>();
	private readonly threshold: number;
	private readonly baseBlockMs: number;
	private readonly maxBlockMs: number;
	private readonly resetAfterMs: number;
	private readonly maxKeys: number;

	constructor(options: FailureLimiterOptions) {
		this.threshold = options.threshold;
		this.baseBlockMs = options.baseBlockMs;
		this.maxBlockMs = options.maxBlockMs;
		this.resetAfterMs = options.resetAfterMs;
		this.maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
	}

	/**
	 * 只读判定：这个键现在能不能继续尝试。
	 *
	 * @param key - 计数维度。
	 * @param now - 当前时刻。
	 * @returns 是否被封锁与剩余等待时间。
	 */
	check(key: string, now: number = Date.now()): FailureVerdict {
		const entry = this.entries.get(key);
		if (entry === undefined) return { blocked: false, retryAfterMs: 0 };
		if (now - entry.lastFailureAt >= this.resetAfterMs) {
			// 长时间没有新失败：计数作废，等价于从未失败。
			this.entries.delete(key);
			return { blocked: false, retryAfterMs: 0 };
		}
		if (entry.blockedUntil > now) {
			return { blocked: true, retryAfterMs: entry.blockedUntil - now };
		}
		return { blocked: false, retryAfterMs: 0 };
	}

	/**
	 * 记一次失败，并返回记完之后的状态。
	 *
	 * @param key - 计数维度。
	 * @param now - 当前时刻。
	 * @returns 记录后的判定（刚越过阈值时即为封锁）。
	 */
	recordFailure(key: string, now: number = Date.now()): FailureVerdict {
		const previous = this.entries.get(key);
		const stale =
			previous === undefined ||
			now - previous.lastFailureAt >= this.resetAfterMs;
		const failures = stale ? 1 : previous.failures + 1;

		let blockedUntil = 0;
		if (failures >= this.threshold) {
			// 越过阈值后每多失败一次，封锁时长翻倍，直到上限。
			const step = this.baseBlockMs * 2 ** (failures - this.threshold);
			blockedUntil = now + Math.min(this.maxBlockMs, step);
		}
		this.entries.set(key, { failures, blockedUntil, lastFailureAt: now });
		evictIfNeeded(this.entries, this.maxKeys);

		return blockedUntil > now
			? { blocked: true, retryAfterMs: blockedUntil - now }
			: { blocked: false, retryAfterMs: 0 };
	}

	/** 清掉一个键（登录成功后调用）。 */
	reset(key: string): void {
		this.entries.delete(key);
	}

	/** 清空全部计数（测试与排障用）。 */
	clear(): void {
		this.entries.clear();
	}

	/** 当前跟踪的键数量。 */
	get size(): number {
		return this.entries.size;
	}
}
