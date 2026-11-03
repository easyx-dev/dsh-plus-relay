/**
 * frp 钩子判定逻辑的单测：来源校验、密钥校验、设备身份与命名空间策略。
 *
 * 这些用例守的是「接入认证没有随着数据面外流」这条不变量——钩子服务的判定
 * 是第②层认证的唯一实现处。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 三段式：先静态 mock，再用 hoisted 值 mock 掉数据库，最后 import 被测模块。
const mockState = vi.hoisted(() => ({ rows: [] as unknown[] }));

vi.mock("#/db/index", () => {
	const chain = {
		select: () => chain,
		from: () => chain,
		where: () => chain,
		limit: () => Promise.resolve(mockState.rows),
	};
	return { db: chain };
});

vi.mock("#/shared-services/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { createHash } from "node:crypto";
import {
	forgetPresence,
	frpInternalDomain,
	frpProxyName,
	handleLogin,
	handleNewProxy,
	isDeviceFresh,
	isHookSourceAllowed,
	PRESENCE_FRESH_MS,
	rememberPresence,
	resetFrpPresence,
	verifyHookPathSecret,
} from "../frp-hooks.server";

/** 造一条设备记录。 */
function device(overrides: Record<string, unknown> = {}) {
	return {
		id: "dev-1",
		name: "测试机",
		keyHash: createHash("sha256").update("secret-key").digest("hex"),
		keyFingerprint: "secret-key".slice(0, 16),
		platform: null,
		dshVersion: null,
		status: "active",
		frpUser: null,
		frpProxy: null,
		lastSeenAt: null,
		lastSeenIp: null,
		createdAt: new Date(),
		updatedAt: new Date(),
		deletedAt: null,
		...overrides,
	};
}

describe("isHookSourceAllowed", () => {
	it("接受 loopback", () => {
		for (const addr of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "127.0.0.5"])
			expect(isHookSourceAllowed(addr)).toBe(true);
	});

	it("接受容器/私有网段（frps 与 relay 是两个容器）", () => {
		// 这条来自真实部署：frps 通过服务名回调时来源是容器网段地址，
		// 按 loopback 判定会让所有隧道接入失败。
		for (const addr of [
			"172.17.0.2",
			"172.18.0.5",
			"172.31.255.1",
			"10.0.0.1",
			"192.168.1.10",
			"::ffff:172.18.0.2",
			"fd00::1",
		])
			expect(isHookSourceAllowed(addr)).toBe(true);
	});

	it("拒绝公网来源与缺失地址", () => {
		for (const addr of [
			undefined,
			"",
			"8.8.8.8",
			"203.0.113.7",
			"172.15.0.1",
			"172.32.0.1",
		])
			expect(isHookSourceAllowed(addr)).toBe(false);
	});
});

describe("verifyHookPathSecret", () => {
	const original = process.env.FRP_HOOK_SECRET;

	afterEach(() => {
		if (original === undefined) delete process.env.FRP_HOOK_SECRET;
		else process.env.FRP_HOOK_SECRET = original;
	});

	it("未配置密钥时拒绝一切请求", () => {
		delete process.env.FRP_HOOK_SECRET;
		expect(verifyHookPathSecret("anything")).toBe(false);
		expect(verifyHookPathSecret(undefined)).toBe(false);
	});

	it("配置后只接受完全匹配的密钥", () => {
		process.env.FRP_HOOK_SECRET = "s3cret";
		expect(verifyHookPathSecret("s3cret")).toBe(true);
		expect(verifyHookPathSecret("s3cret ")).toBe(false);
		expect(verifyHookPathSecret("S3CRET")).toBe(false);
		expect(verifyHookPathSecret("")).toBe(false);
		expect(verifyHookPathSecret(undefined)).toBe(false);
	});
});

describe("handleLogin", () => {
	beforeEach(() => {
		mockState.rows = [];
		resetFrpPresence();
	});

	it("缺少设备标识时拒绝", async () => {
		expect(await handleLogin({}, undefined)).toEqual({
			kind: "reject",
			reason: "missing device identity",
		});
		expect(await handleLogin({ deviceId: "dev-1" }, undefined)).toMatchObject({
			kind: "reject",
		});
	});

	it("设备不存在时拒绝", async () => {
		mockState.rows = [];
		const result = await handleLogin(
			{ deviceId: "dev-1", deviceKey: "secret-key" },
			undefined,
		);
		expect(result).toEqual({
			kind: "reject",
			reason: "device credential rejected",
		});
	});

	it("密钥不匹配时拒绝", async () => {
		mockState.rows = [device()];
		const result = await handleLogin(
			{ deviceId: "dev-1", deviceKey: "wrong" },
			undefined,
		);
		expect(result).toEqual({
			kind: "reject",
			reason: "device credential rejected",
		});
	});

	it("设备非 active 时拒绝并给出状态", async () => {
		mockState.rows = [device({ status: "disabled" })];
		const result = await handleLogin(
			{ deviceId: "dev-1", deviceKey: "secret-key" },
			undefined,
		);
		expect(result).toEqual({ kind: "reject", reason: "device is disabled" });
	});

	it("密钥与状态都正确时放行并记录心跳", async () => {
		mockState.rows = [device()];
		const result = await handleLogin(
			{ deviceId: "dev-1", deviceKey: "secret-key" },
			"127.0.0.1",
		);
		expect(result).toEqual({ kind: "allow" });
		expect(isDeviceFresh("dev-1")).toBe(true);
	});
});

describe("handleNewProxy", () => {
	it("代理名必须与设备一一对应", () => {
		const result = handleNewProxy({
			proxy_name: "someone-else",
			proxy_type: "http",
			custom_domains: [frpInternalDomain("dev-1")],
			user: { metas: { deviceId: "dev-1" } },
		});
		expect(result).toEqual({
			kind: "reject",
			reason: "proxy name does not match the device",
		});
	});

	it("只允许 http 类型（其余类型由 allowPorts 另行封死）", () => {
		const result = handleNewProxy({
			proxy_name: frpProxyName("dev-1"),
			proxy_type: "tcp",
			custom_domains: [frpInternalDomain("dev-1")],
			user: { metas: { deviceId: "dev-1" } },
		});
		expect(result).toEqual({
			kind: "reject",
			reason: "only http proxies are allowed",
		});
	});

	it("虚拟域名必须属于该设备", () => {
		const result = handleNewProxy({
			proxy_name: frpProxyName("dev-1"),
			proxy_type: "http",
			custom_domains: [frpInternalDomain("dev-2")],
			user: { metas: { deviceId: "dev-1" } },
		});
		expect(result).toEqual({
			kind: "reject",
			reason: "domain does not belong to the device",
		});
	});

	it("缺少设备身份时拒绝", () => {
		const result = handleNewProxy({
			proxy_name: frpProxyName("dev-1"),
			proxy_type: "http",
			custom_domains: [frpInternalDomain("dev-1")],
		});
		expect(result).toEqual({
			kind: "reject",
			reason: "proxy has no device identity",
		});
	});

	it("三项都匹配时放行", () => {
		const result = handleNewProxy({
			proxy_name: frpProxyName("dev-1"),
			proxy_type: "http",
			custom_domains: [frpInternalDomain("dev-1")],
			user: { metas: { deviceId: "dev-1" } },
		});
		expect(result).toEqual({ kind: "allow" });
	});
});

describe("在线状态", () => {
	beforeEach(() => resetFrpPresence());

	it("无心跳的设备不算在线", () => {
		expect(isDeviceFresh("dev-1")).toBe(false);
	});

	it("心跳过期后不再算在线", () => {
		rememberPresence("dev-1", "127.0.0.1");
		expect(isDeviceFresh("dev-1")).toBe(true);
		vi.useFakeTimers();
		vi.setSystemTime(Date.now() + PRESENCE_FRESH_MS + 1);
		expect(isDeviceFresh("dev-1")).toBe(false);
		vi.useRealTimers();
	});

	it("forgetPresence 立即注销在线状态", () => {
		rememberPresence("dev-1", "127.0.0.1");
		forgetPresence("dev-1");
		expect(isDeviceFresh("dev-1")).toBe(false);
	});
});
