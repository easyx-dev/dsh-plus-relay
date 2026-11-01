/**
 * 设备授权页：`/bind?code=<设备码>`。
 *
 * 目标机插件申请设备码后把用户带到这里。用户在**relay 自己的页面**上
 * 登录并确认授权 —— 账号密码从不经过目标机（见 relay 侧
 * `app/src/services/device/device-bind.server.ts` 的模块注释）。
 *
 * ## 为什么不显示设备码
 *
 * 设备码是**插件与自己**之间的凭据（谁拿到明文谁能领密钥），对用户没有意义：
 * 用户要做的事只有「登录」和「确认这是我要接入的机器」。因此本页只展示
 * 插件上报的识别信息，明文码一律不渲染。
 *
 * ## 未登录时只跳管理端登录页
 *
 * 单人部署下设备归属人就是管理员，登录态是管理端的 `admin_token` cookie。
 * 未登录时给出一个带 `redirect` 的登录按钮，登录后回到本页；不在此页重复实现
 * 一套登录表单（那正是两套用户体系时代的产物）。
 *
 * ## 已登录时为什么还要点一次「授权此设备」
 *
 * 授权页与 `/d/<id>/` **同源**：设备一旦绑定，用户点进设备就是加载那台机器的
 * DSH 前端 JS，而管理端登录态就在该源的 cookie 里。若「打开链接即绑定」，
 * 一条诱导链接就能把别人的机器悄悄绑到当前用户名下并借冒名的 DSH 页面接触其会话。
 * 设备码只给发起方（64 bit 熵）已挡住主动伪造，这一次点击是链路里剩下的确认点。
 */

import { message } from "@fsdx/ui-spa/antd-static";
import { createFileRoute } from "@tanstack/react-router";
import { Alert, Button, Card, Space, Tag, Typography } from "antd";
import { useState } from "react";
import { useTranslation } from "#/components/providers";
import { getCurrentAdminSFn } from "#/services/admin-auth/admin-auth.functions";
import { sfnUnwrap } from "#/utils/sfn-error";
import { approveBindSFn, inspectBindSFn } from "./-mods/bind.functions";

export const Route = createFileRoute("/bind/")({
	// 授权需要读取当前登录态（HttpOnly cookie），服务端渲染时拿不到，
	// 因此鉴权与数据加载都放在浏览器执行。
	// 未登录用户仍能看到设备信息（那部分是公开 SFn），再按页面提示去登录。
	ssr: false,
	// 设备码来自查询串；只接受字符串，缺失时页面走「无效」分支。
	validateSearch: (search: Record<string, unknown>): { code?: string } =>
		typeof search.code === "string" && search.code !== ""
			? { code: search.code }
			: {},
	loaderDeps: ({ search }) => ({ code: search.code }),
	loader: async ({ deps }) => {
		const [info, user] = await Promise.all([
			deps.code === undefined
				? Promise.resolve({ found: false as const })
				: inspectBindSFn({ data: { code: deps.code } }),
			getCurrentAdminSFn(),
		]);
		return { info, user };
	},
	component: BindPage,
});

function BindPage() {
	const { code } = Route.useSearch();
	const { info, user } = Route.useLoaderData();
	const { t } = useTranslation();
	const [busy, setBusy] = useState(false);
	const [approved, setApproved] = useState(info.found ? info.approved : false);
	const signedIn = user !== null;

	/** 确认授权：把该设备码归到当前用户名下。 */
	async function approve(): Promise<void> {
		if (code === undefined) return;
		setBusy(true);
		try {
			const [result] = await sfnUnwrap(approveBindSFn({ data: { code } }));
			if (!result?.success) {
				message.error(result?.message ?? t("授权失败"));
				return;
			}
			setApproved(true);
			message.success(t("已授权，请回到目标机继续"));
		} finally {
			setBusy(false);
		}
	}

	// 无效码：没有可授权的对象，直接给结论。
	if (!info.found) {
		return (
			<Shell title={t("设备授权")}>
				<Typography.Paragraph type="secondary">
					{t("设备码无效、已过期或已被使用。请在目标机重新发起绑定。")}
				</Typography.Paragraph>
			</Shell>
		);
	}

	return (
		<Shell title={t("设备授权")}>
			<Space direction="vertical" size={12} className="w-full">
				<Space size={8}>
					<Typography.Text strong>{info.requestedName}</Typography.Text>
					<Tag color={approved ? "green" : "default"}>
						{approved ? t("已授权") : t("待确认")}
					</Tag>
				</Space>
				<Typography.Text type="secondary" className="!text-sm">
					{[info.platform, info.dshVersion].filter(Boolean).join(" · ") ||
						t("未上报平台信息")}
				</Typography.Text>

				{approved ? (
					<Typography.Text type="secondary">
						{t("该设备已授权，可以直接回到目标机；隧道会在几秒内建立。")}
					</Typography.Text>
				) : signedIn ? (
					<Space direction="vertical" size={8} className="w-full">
						<Alert
							type="info"
							showIcon
							message={t("请确认这是你要接入的机器")}
							description={t(
								"授权后该设备会归属你的账号，你可以在「我的设备」里访问它。",
							)}
						/>
						<Button
							type="primary"
							disabled={busy}
							onClick={() => void approve()}
						>
							{busy ? t("处理中…") : t("授权此设备")}
						</Button>
					</Space>
				) : (
					<Space direction="vertical" size={12} className="w-full">
						<Typography.Text type="secondary">
							{t("登录你的账号以授权这台机器。")}
						</Typography.Text>
						<Button
							type="primary"
							href={`/admin/login?redirect=${encodeURIComponent(
								code === undefined ? "/bind" : `/bind?code=${code}`,
							)}`}
						>
							{t("登录")}
						</Button>
					</Space>
				)}
			</Space>
		</Shell>
	);
}

/** 统一的页面外壳，避免两个分支各写一遍卡片结构。 */
function Shell({
	title,
	children,
}: {
	title: string;
	children: React.ReactNode;
}) {
	return (
		<main className="mx-auto flex w-full max-w-lg flex-col justify-center px-4 py-12">
			<Card>
				<Typography.Title level={5}>{title}</Typography.Title>
				{children}
			</Card>
		</main>
	);
}
