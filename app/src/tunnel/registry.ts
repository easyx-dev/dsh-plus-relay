/**
 * 在线隧道注册表：deviceId → 活跃隧道。
 *
 * ## 为什么只在内存
 *
 * 注册表刻意不持久化。relay 重启 = 所有隧道断开 = 访问立即失效，
 * 这正是「切断隧道是唯一止损手段」这一性质的自然体现
 * （见 dsh-plus/docs/04-风险与运维.md）。
 *
 * ## 为什么一个设备一条隧道
 *
 * 同一台机器重复连接（例如进程重启后旧连接尚未超时）时，保留最新的一条
 * 并主动关闭旧的，避免「浏览器请求被路由到一条已死的连接」这种难查的故障。
 */

import type { TunnelSession } from "./session.js";
import type { WebSocketPeer } from "./types.js";

/** 一条活跃隧道。 */
export interface LiveTunnel {
	/** 设备主键（数据库中的 id）。 */
	readonly deviceId: string;
	/** 设备名，仅用于日志与展示。 */
	readonly deviceName: string;
	/** 隧道对端。 */
	readonly peer: WebSocketPeer;
	/** 该连接的会话：浏览器请求经它多路复用到插件。 */
	readonly session: TunnelSession;
	/** 建立时刻（毫秒时间戳）。 */
	readonly connectedAt: number;
	/** 来源地址，用于审计。 */
	readonly remoteAddress: string | undefined;
	/** 该设备允许的公开 authority（例如 dev.example）。 */
	readonly publicHost: string;
}

/** 注册结果，供调用方决定日志与审计。 */
export type AttachResult =
	| { readonly kind: "attached"; readonly replaced: LiveTunnel | undefined }
	| { readonly kind: "rejected"; readonly reason: string };

/** 在线隧道注册表。 */
class TunnelRegistry {
	/** deviceId → 隧道。 */
	private readonly byDevice = new Map<string, LiveTunnel>();
	/** authority → deviceId，用于按 Host 路由浏览器请求。 */
	private readonly byHost = new Map<string, string>();

	/**
	 * 登记一条新隧道。
	 *
	 * 同一设备已有连接时替换它：旧连接被主动关闭，注册表只保留最新的一条。
	 *
	 * @param tunnel - 待登记的隧道。
	 * @returns 登记结果，含被替换的旧隧道（若有）。
	 */
	attach(tunnel: LiveTunnel): AttachResult {
		const host = tunnel.publicHost.trim().toLowerCase();
		if (host === "") {
			return {
				kind: "rejected",
				reason: "device has no publicHost configured",
			};
		}

		// 同一 authority 只能属于一个设备，否则浏览器请求的归属就是不确定的。
		const existingForHost = this.byHost.get(host);
		if (existingForHost !== undefined && existingForHost !== tunnel.deviceId) {
			return {
				kind: "rejected",
				reason: `publicHost ${host} is already served by device ${existingForHost}`,
			};
		}

		const replaced = this.byDevice.get(tunnel.deviceId);
		if (replaced !== undefined) this.detach(replaced.deviceId);

		this.byDevice.set(tunnel.deviceId, tunnel);
		this.byHost.set(host, tunnel.deviceId);
		return { kind: "attached", replaced };
	}

	/**
	 * 移除一条隧道。
	 *
	 * @param deviceId - 设备主键。
	 * @returns 被移除的隧道，若本就不存在则为 undefined。
	 */
	detach(deviceId: string): LiveTunnel | undefined {
		const tunnel = this.byDevice.get(deviceId);
		if (tunnel === undefined) return undefined;
		this.byDevice.delete(deviceId);

		const host = tunnel.publicHost.trim().toLowerCase();
		// 只有当该 authority 仍指向这条隧道时才清理，避免误删新隧道的映射。
		if (this.byHost.get(host) === deviceId) this.byHost.delete(host);
		return tunnel;
	}

	/**
	 * 按 authority 查找隧道。
	 *
	 * @param host - 请求的 Host 头（可含端口）。
	 * @returns 匹配的隧道，或 undefined。
	 */
	findByHost(host: string): LiveTunnel | undefined {
		const normalized = host.trim().toLowerCase();
		// 带端口的 Host 也要能匹配到只登记了域名的设备。
		const bare = normalized.includes(":")
			? normalized.slice(0, normalized.indexOf(":"))
			: normalized;
		const deviceId = this.byHost.get(normalized) ?? this.byHost.get(bare);
		return deviceId === undefined ? undefined : this.byDevice.get(deviceId);
	}

	/**
	 * 按设备主键查找隧道。
	 *
	 * @param deviceId - 设备主键。
	 * @returns 匹配的隧道，或 undefined。
	 */
	findByDevice(deviceId: string): LiveTunnel | undefined {
		return this.byDevice.get(deviceId);
	}

	/**
	 * 列出所有在线隧道。
	 *
	 * @returns 隧道快照（按连接时间升序）。
	 */
	list(): LiveTunnel[] {
		return [...this.byDevice.values()].sort(
			(a, b) => a.connectedAt - b.connectedAt,
		);
	}

	/** 在线设备数量。 */
	get size(): number {
		return this.byDevice.size;
	}

	/**
	 * 主动断开一条隧道（管理端「立即断开」）。
	 *
	 * @param deviceId - 设备主键。
	 * @param reason - 关闭原因，会带给插件。
	 * @returns 是否确实断开了一条在线隧道。
	 */
	disconnect(deviceId: string, reason: string): boolean {
		const tunnel = this.detach(deviceId);
		if (tunnel === undefined) return false;
		tunnel.peer.close(1000, reason);
		return true;
	}

	/** 清空注册表（进程关闭时调用）。 */
	clear(): void {
		this.byDevice.clear();
		this.byHost.clear();
	}

	/**
	 * 该 authority 当前是否有在线隧道。
	 *
	 * 与 {@link findByHost} 等价，单独命名是为了让调用点的意图更清楚
	 * （「是否在线」而不是「取隧道」）。
	 *
	 * @param host - 请求的 Host 头。
	 * @returns 是否在线。
	 */
	isHostOnline(host: string): boolean {
		return this.findByHost(host) !== undefined;
	}
}

/**
 * 进程级单例。
 *
 * 通过 `globalThis` 持有：Nitro 在开发模式下可能重新加载模块，而隧道连接
 * 存活于进程而非模块实例，模块级变量会导致注册表与实际连接不同步。
 */
const REGISTRY_KEY = Symbol.for("dsh-plus-relay.tunnelRegistry");

/** 取进程级注册表单例。 */
export function tunnelRegistry(): TunnelRegistry {
	const holder = globalThis as unknown as Record<
		symbol,
		TunnelRegistry | undefined
	>;
	holder[REGISTRY_KEY] ??= new TunnelRegistry();
	return holder[REGISTRY_KEY];
}

export type { TunnelRegistry };
