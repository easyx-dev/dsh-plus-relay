/**
 * 在线隧道注册表：deviceId → 活跃隧道。
 *
 * ## 为什么只在内存
 *
 * 注册表刻意不持久化。relay 重启 = 所有隧道断开 = 访问立即失效，
 * 这正是「切断隧道是唯一止损手段」这一性质的自然体现
 * （见 dsh-plus/docs/04-风险与运维.md）。
 *
 * ## 为什么按 deviceId 索引（而不是 authority）
 *
 * relay 单域名服务多台目标机，用**路径前缀** `/d/<deviceId>/` 区分设备。
 * 设备 ID 是数据库主键（UUID），天然唯一，因此注册表只需要一张
 * deviceId → 隧道的表：既不存在「两个 authority 争一台设备」，也不存在
 * 「一台设备占多个 authority」。
 *
 * 早期实现按 Host（每设备一个域名）索引，那个模型已废弃：
 * 它导致同一域名下**同时只能有一台设备在线**。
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
	/** 设备主键（数据库中的 id）——也是 URL 里的 `/d/<id>/`。 */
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
}

/** 注册结果，供调用方决定日志与审计。 */
export type AttachResult =
	| { readonly kind: "attached"; readonly replaced: LiveTunnel | undefined }
	| { readonly kind: "rejected"; readonly reason: string };

/** 在线隧道注册表。 */
class TunnelRegistry {
	/** deviceId → 隧道。 */
	private readonly byDevice = new Map<string, LiveTunnel>();

	/**
	 * 登记一条新隧道。
	 *
	 * 同一设备已有连接时替换它：旧连接被主动关闭，注册表只保留最新的一条。
	 *
	 * @param tunnel - 待登记的隧道。
	 * @returns 登记结果，含被替换的旧隧道（若有）。
	 */
	attach(tunnel: LiveTunnel): AttachResult {
		if (tunnel.deviceId === "") {
			return { kind: "rejected", reason: "tunnel has no device id" };
		}

		const replaced = this.byDevice.get(tunnel.deviceId);
		if (replaced !== undefined) this.detach(replaced.deviceId);

		this.byDevice.set(tunnel.deviceId, tunnel);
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
		return tunnel;
	}

	/**
	 * 按设备主键查找隧道。
	 *
	 * 这是浏览器请求进入隧道的**唯一**入口：`/d/<deviceId>/…` 里的 id
	 * 直接就是这里的 key。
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
	}

	/**
	 * 该设备当前是否在线。
	 *
	 * 与 {@link findByDevice} 等价，单独命名是为了让调用点的意图更清楚
	 * （「是否在线」而不是「取隧道」）。
	 *
	 * @param deviceId - 设备主键。
	 * @returns 是否在线。
	 */
	isDeviceOnline(deviceId: string): boolean {
		return this.byDevice.has(deviceId);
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
