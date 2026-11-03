/**
 * 设备绑定码表：把「目标机上的插件」与「relay 上的账号」连接起来的一次性凭据。
 *
 * ## 流程
 *
 * ```
 *   目标机插件                      relay                        浏览器
 *   ──────────                      ─────                        ──────
 *   ① POST /api/tunnel/bind/start ─→ 生成 code，返回
 *                                   返回 {code, verifyUrl}  ──→ ② 用户打开 verifyUrl
 *                                                                  登录（若无登录态）
 *                                                                  ③ POST …/approve
 *                                   把 code 绑到该 clientUserId
 *   ④ GET  /api/tunnel/bind/poll ─→ 已批准？是则签发设备密钥
 *      拿到 deviceKey，存凭据库
 *```
 *
 * ## 为什么用「设备码」而不是让插件直接收账号密码
 *
 * 插件运行在**目标机**上，把 relay 账号密码交给它意味着：密码要落到那台机器的
 * 进程内存与请求里，目标机被入侵即等于 relay 账号泄漏。设备码流程让**账号密码只进
 * relay 自己的网页**，插件拿到的只是它自己那份一次性、单设备的密钥。
 * 这也是 `gh auth login` / `docker login --device-code` 的通行做法。
 *
 * ## 唯一的接入通道
 *
 * 本流程是设备进入 relay 的唯一方式：设备**必然**归属某个已登录的账号
 * （管理员只负责事后管理，见 `services/device/device-admin.server.ts`）。
 */

import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { pk, timestamps } from "./columns";

export const tunnelBindCode = sqliteTable(
	"tunnel_bind_code",
	{
		...pk(),
		/** 设备码哈希（sha256 十六进制）：明文只在生成时返回给发起方一次。 */
		codeHash: text("code_hash").notNull(),
		/**
		 * 设备码明文的前缀，仅用于在界面/日志里人工核对（不含足够信息复原明文）。
		 * 形如 `ABCD`，展示为 `ABCD-****`。
		 */
		codePrefix: text("code_prefix").notNull(),
		/** 发起绑定的插件上报的设备名，用于让用户在授权页上认出是哪台机器。 */
		requestedName: text("requested_name").notNull(),
		/** 插件上报的平台与 DSH 版本，仅用于展示。 */
		platform: text("platform"),
		dshVersion: text("dsh_version"),
		/**
		 * 插件上报的安装标识（见 tunnel_device.installationId）。
		 *
		 * 领取密钥时据此判断「这台机器是否已经绑定过」：是则复用原设备行、
		 * 只轮换密钥，从而让 /d/<id>/ 地址在重绑后保持稳定。
		 * 为空表示旧版插件，退化为「每次都新建」。
		 */
		installationId: text("installation_id"),
		/** 过期时刻。设备码短时有效，避免长期挂着的待批准请求。 */
		expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
		/** 被哪个账号批准（当前为管理端账号 id）；非空即已批准。 */
		approvedByUserId: text("approved_by_user_id"),
		/** 批准时刻。 */
		approvedAt: integer("approved_at", { mode: "timestamp_ms" }),
		/** 插件领取设备密钥的时刻；非空即已完成，设备码不可再用。 */
		claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
		/** 领取后建出的设备。 */
		deviceId: text("device_id"),
		...timestamps(),
	},
	(table) => [
		index("idx_tunnel_bind_code_hash").on(table.codeHash),
		index("idx_tunnel_bind_code_expires").on(table.expiresAt),
	],
);

export type TunnelBindCode = typeof tunnelBindCode.$inferSelect;
