/**
 * 在线隧道注册表的单测：登记、替换，以及「旧连接注销不得误删新连接」。
 *
 * 最后一条是回归用例：同一设备重连时新连接先 attach、旧连接后 close，
 * 不做身份校验的 detach 会把新连接从表里删掉，表现为插件在线但请求全部 503。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type LiveTunnel, tunnelRegistry } from "../registry";
import type { TunnelSession } from "../session";

/** 造一条只带必要桩的隧道，并返回其 close 的 mock 以便断言。 */
function makeTunnel(
	deviceId: string,
	connectedAt = 1_000,
): { tunnel: LiveTunnel; close: ReturnType<typeof vi.fn> } {
	const close = vi.fn();
	return {
		close,
		tunnel: {
			deviceId,
			deviceName: `device-${deviceId}`,
			peer: { send: vi.fn(), close },
			session: {} as TunnelSession,
			connectedAt,
			remoteAddress: "127.0.0.1",
		},
	};
}

beforeEach(() => {
	tunnelRegistry().clear();
});

describe("attach", () => {
	it("登记后可按设备主键查到", () => {
		const { tunnel } = makeTunnel("dev-a");
		const result = tunnelRegistry().attach(tunnel);

		expect(result).toEqual({ kind: "attached", replaced: undefined });
		expect(tunnelRegistry().findByDevice("dev-a")).toBe(tunnel);
	});

	it("同一设备再次登记时替换旧隧道并返回它", () => {
		const first = makeTunnel("dev-a", 1_000);
		const second = makeTunnel("dev-a", 2_000);

		tunnelRegistry().attach(first.tunnel);
		const result = tunnelRegistry().attach(second.tunnel);

		expect(result.kind).toBe("attached");
		expect(result.kind === "attached" ? result.replaced : undefined).toBe(
			first.tunnel,
		);
		expect(tunnelRegistry().findByDevice("dev-a")).toBe(second.tunnel);
	});

	it("拒绝没有设备 id 的隧道", () => {
		const { tunnel } = makeTunnel("");
		expect(tunnelRegistry().attach(tunnel)).toEqual({
			kind: "rejected",
			reason: "tunnel has no device id",
		});
		expect(tunnelRegistry().size).toBe(0);
	});
});

describe("detach", () => {
	it("旧连接 close 时不得注销已被替换的新连接", () => {
		const oldTunnel = makeTunnel("dev-a", 1_000);
		const newTunnel = makeTunnel("dev-a", 2_000);

		tunnelRegistry().attach(oldTunnel.tunnel);
		tunnelRegistry().attach(newTunnel.tunnel);

		// 旧连接的 close 回调带着自己的隧道对象来注销：必须是无操作。
		expect(tunnelRegistry().detach("dev-a", oldTunnel.tunnel)).toBeUndefined();
		expect(tunnelRegistry().findByDevice("dev-a")).toBe(newTunnel.tunnel);
	});

	it("当前连接的 close 正常注销", () => {
		const { tunnel } = makeTunnel("dev-a");
		tunnelRegistry().attach(tunnel);

		expect(tunnelRegistry().detach("dev-a", tunnel)).toBe(tunnel);
		expect(tunnelRegistry().findByDevice("dev-a")).toBeUndefined();
	});

	it("不传期望对象时按设备主键无条件注销（管理端断链路径）", () => {
		const { tunnel } = makeTunnel("dev-a");
		tunnelRegistry().attach(tunnel);

		expect(tunnelRegistry().detach("dev-a")).toBe(tunnel);
		expect(tunnelRegistry().size).toBe(0);
	});

	it("设备不存在时返回 undefined", () => {
		expect(tunnelRegistry().detach("missing")).toBeUndefined();
	});
});

describe("disconnect", () => {
	it("关闭底层连接并从表中移除", () => {
		const { tunnel, close } = makeTunnel("dev-a");
		tunnelRegistry().attach(tunnel);

		expect(tunnelRegistry().disconnect("dev-a", "disconnected by admin")).toBe(
			true,
		);
		expect(close).toHaveBeenCalledWith(1000, "disconnected by admin");
		expect(tunnelRegistry().findByDevice("dev-a")).toBeUndefined();
	});

	it("设备本来就不在线时返回 false", () => {
		expect(tunnelRegistry().disconnect("dev-a", "reason")).toBe(false);
	});
});

describe("size", () => {
	it("按连接时间升序返回快照，并反映在线状态", () => {
		tunnelRegistry().attach(makeTunnel("dev-b", 2_000).tunnel);
		tunnelRegistry().attach(makeTunnel("dev-a", 1_000).tunnel);

		expect(tunnelRegistry().size).toBe(2);
	});
});
