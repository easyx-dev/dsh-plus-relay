/**
 * 设备表：登记被授权通过隧道接入的机器。
 *
 * 密钥只存哈希：注册时明文仅返回一次，此后 relay 无法还原。
 * 由于设备密钥等价于「把本机 DSH 暴露到公网」的授权，
 * 这里同时保留指纹与最近使用信息，供审计与吊销判断。
 */

import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { pk, softDelete, timestamps } from "./columns";

export const tunnelDevice = sqliteTable(
	"tunnel_device",
	{
		...pk(),
		/** 设备名：人工可读，用于管理界面识别（不参与鉴权）。 */
		name: text().notNull(),
		/** 设备密钥哈希（sha256 十六进制）。 */
		keyHash: text("key_hash").notNull(),
		/** 密钥指纹（前 16 位），日志里标识设备而不泄露密钥。 */
		keyFingerprint: text("key_fingerprint").notNull(),
		/** 设备上报的平台信息，仅用于展示。 */
		platform: text("platform"),
		/** 设备上报的 DSH 版本，仅用于展示。 */
		dshVersion: text("dsh_version"),
		/** active | disabled | revoked。只有 active 允许建立隧道。 */
		status: text().default("active").notNull(),
		/**
		 * 安装标识：同一份 DSH 安装（同一个 `~/.dsh`）重绑时复用同一台设备。
		 *
		 * ## 为什么不用硬件指纹
		 *
		 * 指纹（IOPlatformUUID / MAC / hostname）有三个问题：
		 * 1. **会变**：换网卡、Docker 重建、迁移宿主机都会改变它；
		 * 2. **该变时不变**：机器转手、重装 DSH 后指纹依旧，但语义上已是新设备；
		 * 3. **隐私反模式**：硬件 UUID 发给服务端长期保存，等于不可撤销的标签。
		 *
		 * 改为由**插件自己生成随机 UUID** 并持久化在凭据库的独立 key 里
		 * （unbind 不删它）。稳定性由我们控制的存储保证，而不是由硬件特征推断；
		 * 用户删掉 `~/.dsh` 即等于「这是一台新设备」——这正是想要的语义。
		 *
		 * 为空 = 旧版插件绑定的设备（未上报该值），此时退化为「每次都新建」。
		 */
		installationId: text("installation_id"),
		/**
		 * frp 的 user 字段，值恒等于本表主键。
		 *
		 * frps 的 `Login` / `NewProxy` 钩子把它带回来，relay 据此判定网关侧
		 * 的代理归属。单独建列而不是复用 id：将来若要允许一台设备占用多个
		 * 代理名，这里可以独立演进。
		 */
		frpUser: text("frp_user"),
		/** frp 代理名，固定 `d-<id>`；`CloseProxy` 据此定位。 */
		frpProxy: text("frp_proxy"),
		/** 最近一次隧道建立时间。 */
		lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
		/** 最近一次隧道来源地址。 */
		lastSeenIp: text("last_seen_ip"),
		...timestamps(),
		...softDelete(),
	},
	(table) => [
		// 设备以主键（UUID）唯一标识，对外经 `/d/<id>/` 访问，因此不再需要
		// authority 唯一约束——早期「每设备一个域名」的模型已废弃。
		index("idx_tunnel_device_status").on(table.status),
	],
);

export type TunnelDevice = typeof tunnelDevice.$inferSelect;
export type NewTunnelDevice = typeof tunnelDevice.$inferInsert;
