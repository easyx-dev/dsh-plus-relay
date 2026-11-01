/**
 * 限流器单测：固定窗口计数与连续失败退避。
 *
 * 时间一律注入，不碰真实时钟——这两个类的行为全在「何时归零、何时封锁」，
 * 用 fake timer 反而绕了远路。
 */
import { describe, expect, it } from "vitest";
import { retryAfterSeconds } from "../index";
import { FailureLimiter, WindowLimiter } from "../limiter";

describe("WindowLimiter", () => {
	it("配额内放行，超出后拒绝并给出剩余窗口时间", () => {
		const limiter = new WindowLimiter({ limit: 2, windowMs: 1_000 });

		expect(limiter.consume("k", 0)).toEqual({
			allowed: true,
			retryAfterMs: 0,
			remaining: 1,
		});
		expect(limiter.consume("k", 100)).toMatchObject({
			allowed: true,
			remaining: 0,
		});

		const rejected = limiter.consume("k", 400);
		expect(rejected.allowed).toBe(false);
		expect(rejected.retryAfterMs).toBe(600);
	});

	it("窗口结束后重新计数", () => {
		const limiter = new WindowLimiter({ limit: 1, windowMs: 1_000 });
		limiter.consume("k", 0);
		expect(limiter.consume("k", 500).allowed).toBe(false);
		expect(limiter.consume("k", 1_000).allowed).toBe(true);
	});

	it("不同键互不影响，reset 只清一个键", () => {
		const limiter = new WindowLimiter({ limit: 1, windowMs: 1_000 });
		limiter.consume("a", 0);
		limiter.consume("b", 0);

		limiter.reset("a");

		expect(limiter.consume("a", 10).allowed).toBe(true);
		expect(limiter.consume("b", 10).allowed).toBe(false);
	});

	it("键数量超过上限时淘汰最旧的键（防止被请求方撑爆内存）", () => {
		const limiter = new WindowLimiter({
			limit: 1,
			windowMs: 1_000,
			maxKeys: 2,
		});
		limiter.consume("first", 0);
		limiter.consume("second", 0);
		limiter.consume("third", 0);

		expect(limiter.size).toBe(2);
		// "first" 已被淘汰：它重新计数，因此放行。
		expect(limiter.consume("first", 10).allowed).toBe(true);
	});
});

describe("FailureLimiter", () => {
	const options = {
		threshold: 3,
		baseBlockMs: 1_000,
		maxBlockMs: 4_000,
		resetAfterMs: 60_000,
	} as const;

	it("未达阈值不封锁", () => {
		const limiter = new FailureLimiter(options);

		expect(limiter.recordFailure("k", 0).blocked).toBe(false);
		expect(limiter.recordFailure("k", 10).blocked).toBe(false);
		expect(limiter.check("k", 20)).toEqual({
			blocked: false,
			retryAfterMs: 0,
		});
	});

	it("达到阈值后封锁，时长为 base", () => {
		const limiter = new FailureLimiter(options);
		limiter.recordFailure("k", 0);
		limiter.recordFailure("k", 0);
		const verdict = limiter.recordFailure("k", 0);

		expect(verdict.blocked).toBe(true);
		expect(verdict.retryAfterMs).toBe(1_000);
		expect(limiter.check("k", 500).blocked).toBe(true);
		expect(limiter.check("k", 1_000).blocked).toBe(false);
	});

	it("继续失败时封锁时长翻倍，并在上限处截断", () => {
		const limiter = new FailureLimiter(options);
		for (let failure = 0; failure < 3; failure += 1)
			limiter.recordFailure("k", 0);

		// 第 4 次失败：2 倍
		expect(limiter.recordFailure("k", 1_100).retryAfterMs).toBe(2_000);
		// 第 5 次失败：4 倍，正好是上限
		expect(limiter.recordFailure("k", 3_200).retryAfterMs).toBe(4_000);
		// 第 6 次失败：8 倍被截断到上限
		expect(limiter.recordFailure("k", 7_300).retryAfterMs).toBe(4_000);
	});

	it("长时间没有新失败后计数作废", () => {
		const limiter = new FailureLimiter(options);
		for (let failure = 0; failure < 3; failure += 1)
			limiter.recordFailure("k", 0);

		// 超过 resetAfterMs：视为从未失败
		expect(limiter.check("k", 60_000)).toEqual({
			blocked: false,
			retryAfterMs: 0,
		});
	});

	it("登录成功时 reset 清掉计数", () => {
		const limiter = new FailureLimiter(options);
		for (let failure = 0; failure < 3; failure += 1)
			limiter.recordFailure("k", 0);

		limiter.reset("k");

		expect(limiter.check("k", 10).blocked).toBe(false);
		expect(limiter.size).toBe(0);
	});
});

describe("retryAfterSeconds", () => {
	it("向上取整且至少 1 秒", () => {
		expect(retryAfterSeconds(0)).toBe(1);
		expect(retryAfterSeconds(1)).toBe(1);
		expect(retryAfterSeconds(1_001)).toBe(2);
		expect(retryAfterSeconds(30_000)).toBe(30);
	});
});
