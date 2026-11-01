/**
 * 国际化种子数据：初始化预设语言（zh + en）的 UI 翻译
 * 基于 (locale, key) 唯一约束做 upsert，仅写入缺失的条目，
 * 后续新增种子数据可增量写入，已有条目不受影响
 */
import { db } from "#/db/index";
import { uiTranslation } from "#/db/schema";
import { logger } from "#/shared-services/logger";

/**
 * 写入缺失的预置 UI 翻译（基于 (locale, key) 唯一约束 upsert，已有条目不受影响）
 * 启动时调用；新增种子文案后重启即可增量补齐
 */
export async function ensurePresetTranslations(): Promise<void> {
	const now = new Date();
	const rows: (typeof uiTranslation.$inferInsert)[] = [];

	for (const row of SEED_DATA) {
		rows.push({ ...row, createdAt: now, updatedAt: now });
	}

	// 基于 (locale, key) 唯一约束，冲突时跳过，仅插入不存在的条目
	await db.insert(uiTranslation).values(rows).onConflictDoNothing();
	logger.info({ count: rows.length }, "UI 翻译种子数据写入完成");
}

interface SeedRow {
	locale: string;
	key: string;
	value: string;
	valueType?: string;
}

const SEED_EN: SeedRow[] = [
	// common
	{ locale: "en", key: "返回首页", value: "Back to Home" },
	{ locale: "en", key: "暂无数据", value: "No Data" },
	{
		locale: "en",
		key: "加载失败，请稍后重试",
		value: "Failed to load, please try again later",
	},
	{ locale: "en", key: "操作失败", value: "Operation failed" },
	{ locale: "en", key: "删除", value: "Delete" },
	{ locale: "en", key: "删除失败", value: "Delete failed" },
	{ locale: "en", key: "上一页", value: "Previous" },
	{ locale: "en", key: "下一页", value: "Next" },

	// header / 首页
	{ locale: "en", key: "首页", value: "Home" },
	{ locale: "en", key: "切换语言", value: "Switch Language" },
	{ locale: "en", key: "退出登录", value: "Log out" },
	{ locale: "en", key: "进入我的设备", value: "Go to my devices" },
	{ locale: "en", key: "注册", value: "Register" },
	{ locale: "en", key: "登录", value: "Login" },
	{
		locale: "en",
		key: "公网中继：把内网里的 DSH 安全地暴露到浏览器，只需目标机主动连出。",
		value:
			"Public relay: expose the DSH running inside your network to the browser; the target machine only needs an outbound connection.",
	},
	{ locale: "en", key: "多设备并存", value: "Many devices at once" },
	{
		locale: "en",
		key: "一台 relay 可同时承载多台目标机，按 /d/<设备ID>/ 路径区分。",
		value:
			"One relay can serve multiple machines at the same time, each under its own /d/<device-id>/ path.",
	},
	{ locale: "en", key: "出站隧道", value: "Outbound tunnel" },
	{
		locale: "en",
		key: "目标机主动连出，无需公网入站，也不改动机器所在网络。",
		value:
			"The target machine dials out; no inbound port or network change is required.",
	},
	{ locale: "en", key: "登录后授权", value: "Authorize after sign-in" },
	{
		locale: "en",
		key: "浏览器先过 relay 认证，登录管理端后即可访问该设备。",
		value:
			"The browser authenticates with the relay; signing in to the admin console is all it takes to reach a device.",
	},
	{ locale: "en", key: "进入管理后台", value: "Open admin console" },

	// auth
	{ locale: "en", key: "用户登录", value: "User Login" },
	{ locale: "en", key: "用户注册", value: "User Registration" },
	{ locale: "en", key: "用户名", value: "Username" },
	{ locale: "en", key: "密码", value: "Password" },
	{ locale: "en", key: "邮箱", value: "Email" },
	{ locale: "en", key: "邮箱验证码", value: "Email Verification Code" },
	{ locale: "en", key: "登录中", value: "Logging in..." },
	{ locale: "en", key: "登录失败", value: "Login failed" },
	{ locale: "en", key: "登录成功", value: "Login successful" },
	{ locale: "en", key: "忘记密码？", value: "Forgot password?" },
	{ locale: "en", key: "注册中", value: "Registering..." },
	{ locale: "en", key: "注册失败", value: "Registration failed" },
	{ locale: "en", key: "注册成功", value: "Registration successful" },
	{ locale: "en", key: "还没有账号？", value: "Don't have an account?" },
	{ locale: "en", key: "立即注册", value: "Register Now" },
	{ locale: "en", key: "已有账号？", value: "Already have an account?" },
	{ locale: "en", key: "立即登录", value: "Login Now" },
	{ locale: "en", key: "忘记密码", value: "Forgot Password" },
	{ locale: "en", key: "返回登录", value: "Back to Login" },
	{ locale: "en", key: "新密码", value: "New Password" },
	{ locale: "en", key: "请输入新密码", value: "Please enter new password" },
	{ locale: "en", key: "确认新密码", value: "Confirm New Password" },
	{ locale: "en", key: "请确认新密码", value: "Please confirm new password" },
	{ locale: "en", key: "重置中", value: "Resetting..." },
	{ locale: "en", key: "重置密码", value: "Reset Password" },
	{ locale: "en", key: "重置失败", value: "Reset failed" },

	// validation
	{ locale: "en", key: "请输入用户名", value: "Please enter username" },
	{ locale: "en", key: "请输入密码", value: "Please enter password" },
	{ locale: "en", key: "请输入邮箱", value: "Please enter email" },
	{ locale: "en", key: "邮箱格式不正确", value: "Invalid email format" },
	{
		locale: "en",
		key: "密码至少 6 位",
		value: "Password must be at least 6 characters",
	},
	{
		locale: "en",
		key: "请输入验证码",
		value: "Please enter verification code",
	},
	{
		locale: "en",
		key: "验证码为 6 位",
		value: "Verification code is 6 digits",
	},

	// relay 客户端门户：我的设备 / 设备授权
	{ locale: "en", key: "我的设备", value: "My Devices" },
	{ locale: "en", key: "还没有绑定设备", value: "No devices bound yet" },
	{
		locale: "en",
		key: "在目标机的 DSH 设置里打开「Relay 中继」，填入本 relay 的域名并点击「登录」，在弹出的页面里登录并确认授权后，设备就会出现在这里。",
		value:
			"On the target machine, open \u201cRelay\u201d in DSH settings, enter this relay's domain and click \u201cSign in\u201d; sign in and approve on the page that opens, and the device appears here.",
	},
	{ locale: "en", key: "在线", value: "Online" },
	{ locale: "en", key: "离线", value: "Offline" },
	{ locale: "en", key: "未上报平台信息", value: "No platform info reported" },
	{ locale: "en", key: "最后在线：", value: "Last seen: " },
	{ locale: "en", key: "从未连接", value: "Never connected" },
	{ locale: "en", key: "刚刚", value: "Just now" },
	{ locale: "en", key: "访问", value: "Open" },
	{ locale: "en", key: "解绑", value: "Unbind" },
	{ locale: "en", key: "已解绑", value: "Unbound" },
	{ locale: "en", key: "无法进入设备", value: "Cannot open the device" },
	{ locale: "en", key: "解绑失败", value: "Failed to unbind" },
	{
		locale: "en",
		key: "设备离线或已停用",
		value: "The device is offline or disabled",
	},
	{ locale: "en", key: "已登录：", value: "Signed in as " },
	{ locale: "en", key: "设备授权", value: "Device Authorization" },
	{ locale: "en", key: "待确认", value: "Pending" },
	{ locale: "en", key: "已授权", value: "Authorized" },
	{ locale: "en", key: "授权此设备", value: "Authorize this device" },
	{ locale: "en", key: "处理中…", value: "Working..." },
	{ locale: "en", key: "授权失败", value: "Authorization failed" },
	{
		locale: "en",
		key: "已授权，请回到目标机继续",
		value: "Authorized \u2014 return to the target machine to continue",
	},
	{
		locale: "en",
		key: "设备码无效、已过期或已被使用。请在目标机重新发起绑定。",
		value:
			"The device code is invalid, expired, or already used. Start the binding again on the target machine.",
	},
	{
		locale: "en",
		key: "该设备已授权，可以直接回到目标机；隧道会在几秒内建立。",
		value:
			"This device is authorized. Return to the target machine; the tunnel connects within seconds.",
	},
	{
		locale: "en",
		key: "登录你的账号以授权这台机器。",
		value: "Sign in to authorize this machine.",
	},
	{
		locale: "en",
		key: "请确认这是你要接入的机器",
		value: "Confirm this is the machine you want to connect",
	},
	{
		locale: "en",
		key: "授权后该设备会归属你的账号，你可以在「我的设备」里访问它。",
		value:
			"After authorizing, the device belongs to your account and appears under \u201cMy Devices\u201d.",
	},
	{
		locale: "en",
		key: "只显示你账号下的设备。其他账号绑定的机器不会出现在这里。",
		value:
			"Only devices under your account are listed; machines bound by other accounts are not shown.",
	},
];

/** 预置翻译种子数据（当前仅英文；中文即 key 本身，无需种子行） */
export const SEED_DATA: SeedRow[] = [...SEED_EN];
