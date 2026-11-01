/**
 * 隧道会话的单测：升级协商的超时与套接字流的生命周期。
 *
 * 这里守的是一条曾经真实出过的缺陷：`upgrade()` 用 `Promise.race` 加 15 秒
 * 超时，却在协商成功时不撤定时器。定时器到点会 `release(id)`，而协商成功的
 * 套接字流仍挂在这个 id 上——于是每条 mux 都在建立 15 秒后被从流表里删掉，
 * 双向数据静默丢失，浏览器断开也不再通知插件释放上游。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeDataFrame } from "../protocol";
import { TunnelSession } from "../session";

/** 超过升级协商超时（15 秒）的等待量。 */
const PAST_UPGRADE_TIMEOUT_MS = 16_000;

/** 轮询等待某个条件成立（不依赖长时钟）。 */
async function until(predicate: () => boolean, label: string): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`等待超时：${label}`);
}

/** 造一个会话与它的发送记录。 */
function makeSession(): {
	session: TunnelSession;
	sent: (string | Uint8Array)[];
} {
	const sent: (string | Uint8Array)[] = [];
	const session = new TunnelSession({
		send(data) {
			sent.push(data);
		},
		close() {
			/* 测试里不关心关闭 */
		},
	});
	return { session, sent };
}

/** 取会话最近发出的一条控制帧（跳过数据帧）。 */
function lastControl(
	sent: readonly (string | Uint8Array)[],
): Record<string, unknown> {
	for (let index = sent.length - 1; index >= 0; index -= 1) {
		const item = sent[index];
		if (typeof item === "string") {
			return JSON.parse(item) as Record<string, unknown>;
		}
	}
	throw new Error("会话没有发出任何控制帧");
}

afterEach(() => {
	vi.useRealTimers();
});

describe("stream", () => {
	it("流式请求体按块发送，读完才发 end 帧", async () => {
		const { session, sent } = makeSession();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([1, 2]));
				controller.enqueue(new Uint8Array([3]));
				controller.close();
			},
		});

		const pending = session.stream({
			method: "POST",
			path: "/upload",
			headers: {},
			bodyStream: body,
		});
		const id = lastControl(sent).id as number;
		// 请求体发完之前不能有 end：插件以 end 帧触发上游请求。
		expect(lastControl(sent)).toMatchObject({ t: "req", id });
		await until(
			() =>
				sent.some((item) => typeof item === "string" && item.includes('"end"')),
			"end 帧",
		);

		const bodyFrames = sent.filter(
			(item): item is Uint8Array => typeof item !== "string",
		);
		expect(bodyFrames).toHaveLength(2);
		// 二进制帧头是 5 字节（kind + streamId），载荷从第 6 字节开始。
		expect(Array.from(bodyFrames[0]?.subarray(5) ?? [])).toEqual([1, 2]);
		expect(Array.from(bodyFrames[1]?.subarray(5) ?? [])).toEqual([3]);
		expect(lastControl(sent)).toMatchObject({ t: "end", id });

		session.handleInbound(
			JSON.stringify({ t: "res", id, status: 200, headers: {} }),
			undefined,
		);
		const response = await pending;
		expect(response.status).toBe(200);
	});

	it("流式请求体读取失败时取消这条流，而不是挂住", async () => {
		const { session, sent } = makeSession();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([1]));
				controller.error(new Error("读文件失败"));
			},
		});

		const pending = session.stream({
			method: "POST",
			path: "/upload",
			headers: {},
			bodyStream: body,
		});
		// 立刻挂上 catch：拒绝发生在下面的轮询期间，晚挂会被 Node 记为未处理拒绝。
		const settled = pending.then(
			() => undefined,
			(error: unknown) => error,
		);
		const id = lastControl(sent).id as number;
		await until(
			() =>
				sent.some(
					(item) => typeof item === "string" && item.includes('"cancel"'),
				),
			"cancel 帧",
		);
		expect(lastControl(sent)).toMatchObject({ t: "cancel", id });

		// 等待中的调用方必须被明确拒绝，而不是挂到 5 分钟超时。
		const error = await settled;
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("请求体读取失败");
	});
});

describe("upgrade", () => {
	it("协商成功后超时定时器不得释放仍在使用的套接字", async () => {
		vi.useFakeTimers();
		const { session, sent } = makeSession();

		const pending = session.upgrade({ path: "/api/remote.mux", headers: {} });
		const id = lastControl(sent).id as number;

		session.handleInbound(JSON.stringify({ t: "upgraded", id }), undefined);
		const outcome = await pending;
		expect(outcome.kind).toBe("upgraded");

		const writes: Uint8Array[] = [];
		const bound = session.bindSocket(id, {
			write(bytes) {
				writes.push(bytes);
			},
			end() {
				/* 测试里不关心收尾 */
			},
		});
		expect(bound).toBe(true);

		// 跨过协商超时：bug 版本会在这一步把流释放掉。
		await vi.advanceTimersByTimeAsync(PAST_UPGRADE_TIMEOUT_MS);

		const beforeSend = sent.length;
		session.sendSocket(id, new Uint8Array([1, 2, 3]));
		expect(sent.length).toBe(beforeSend + 1);

		session.handleInbound(
			undefined,
			encodeDataFrame("socket", id, new Uint8Array([9])),
		);
		expect(writes).toHaveLength(1);

		session.closeSocket(id, "browser closed");
		expect(lastControl(sent)).toMatchObject({ t: "cancel", id });
	});

	it("协商超时后返回错误，并让这条流彻底作废", async () => {
		vi.useFakeTimers();
		const { session, sent } = makeSession();

		const pending = session.upgrade({ path: "/api/remote.mux", headers: {} });
		const id = lastControl(sent).id as number;

		await vi.advanceTimersByTimeAsync(PAST_UPGRADE_TIMEOUT_MS);
		expect(await pending).toEqual({
			kind: "error",
			message: "升级协商超时",
		});

		// 超时之后迟到的 upgraded 不能把这条已释放的流复活。
		session.handleInbound(JSON.stringify({ t: "upgraded", id }), undefined);
		expect(
			session.bindSocket(id, {
				write() {
					/* 不应被调用 */
				},
				end() {
					/* 不应被调用 */
				},
			}),
		).toBe(false);
	});

	it("绑定前的上游帧先缓冲，绑定后按序补发", async () => {
		const { session, sent } = makeSession();

		const pending = session.upgrade({ path: "/api/remote.mux", headers: {} });
		const id = lastControl(sent).id as number;
		session.handleInbound(JSON.stringify({ t: "upgraded", id }), undefined);
		await pending;

		session.handleInbound(
			undefined,
			encodeDataFrame("socket", id, new Uint8Array([1])),
		);
		session.handleInbound(
			undefined,
			encodeDataFrame("socket", id, new Uint8Array([2])),
		);

		const writes: Uint8Array[] = [];
		session.bindSocket(id, {
			write(bytes) {
				writes.push(bytes);
			},
			end() {
				/* 测试里不关心收尾 */
			},
		});
		expect(writes.map((chunk) => Array.from(chunk))).toEqual([[1], [2]]);
	});

	it("上游在绑定前结束：绑定后立刻收尾", async () => {
		const { session, sent } = makeSession();

		const pending = session.upgrade({ path: "/api/remote.mux", headers: {} });
		const id = lastControl(sent).id as number;
		session.handleInbound(JSON.stringify({ t: "upgraded", id }), undefined);
		await pending;

		session.handleInbound(JSON.stringify({ t: "done", id }), undefined);

		const reasons: string[] = [];
		session.bindSocket(id, {
			write() {
				/* 不应被调用 */
			},
			end(reason) {
				reasons.push(reason);
			},
		});
		expect(reasons).toEqual(["upstream done"]);
	});
});
