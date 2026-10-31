/**
 * `readClientToken` 测试：登录 token **只来自 `Authorization` 头**。
 *
 * 这里刻意断言"cookie 不参与"：早先实现有一个 `client_token` cookie 回退，
 * 但登录流程改为 header 后已无人写那个 cookie，回退成了永不触发的死分支。
 * 若哪天有人重新引入 cookie 承载登录态，这条用例应当失败并迫使重新评估
 * （隧道跳用的是**另一个** `dsh_device_pass` cookie，不属于登录态）。
 */
import { describe, expect, it, vi } from "vitest";

const { mockHeader } = vi.hoisted(() => ({ mockHeader: vi.fn() }));

vi.mock("@tanstack/react-start/server", () => ({
	getRequestHeader: mockHeader,
	// 故意提供 getCookie：若实现里又去读 cookie，本测试必须能发现。
	getCookie: vi.fn(() => "cookie-value-should-be-ignored"),
}));

import { readClientToken } from "#/middleware/client-auth.server";

describe("readClientToken", () => {
	it("从 Authorization 头读出 Bearer token", () => {
		mockHeader.mockReturnValue("Bearer abc.def.ghi");
		expect(readClientToken()).toBe("abc.def.ghi");
	});

	it("大小写不敏感", () => {
		mockHeader.mockReturnValue("bearer abc");
		expect(readClientToken()).toBe("abc");
	});

	it("头缺失时返回 undefined（不回退到 cookie）", () => {
		mockHeader.mockReturnValue(undefined);
		expect(readClientToken()).toBeUndefined();
	});

	it("头格式不对时返回 undefined，而不是把裸值当 token", () => {
		mockHeader.mockReturnValue("abc-without-scheme");
		expect(readClientToken()).toBeUndefined();
	});

	it("只有 scheme 而无 token 时返回 undefined", () => {
		mockHeader.mockReturnValue("Bearer   ");
		expect(readClientToken()).toBeUndefined();
	});
});
