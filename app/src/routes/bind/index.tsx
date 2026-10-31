/**
 * 设备授权页：`/bind?code=<设备码>`。
 *
 * 目标机插件申请设备码后把用户带到这里。用户在**relay 自己的页面**上
 * 登录并确认授权 —— 账号密码从不经过目标机（见 relay 侧
 * `app/src/services/tunnel/tunnel-bind.server.ts` 的模块注释）。
 *
 * ## 为什么不显示设备码
 *
 * 设备码是**插件与自己**之间的凭据（谁拿到明文谁能领密钥），对用户没有意义：
 * 用户要做的事只有「登录」和「确认这是我要接入的机器」。因此本页只展示
 * 插件上报的识别信息，明文码一律不渲染。
 *
 * ## 为什么未登录时在本页内登录，而不是跳 `/login`
 *
 * 「插件点登录 → 弹出页面登录 → 完成」是这条流程的全部用户可见步骤；
 * 跳走再跳回会多一次往返（且目的地要靠 redirect 参数传递）。因此未登录时
 * 直接在本页渲染登录表单，登录成功后**立即**执行授权。
 *
 * ## 已登录时为什么还要点一次「授权此设备」
 *
 * 授权页与 `/d/<id>/` **同源**：设备一旦绑定，用户点进设备就是加载那台机器的
 * DSH 前端 JS，而客户端登录态就在该源的 localStorage 里。若「打开链接即绑定」，
 * 一条诱导链接就能把别人的机器悄悄绑到受害者名下并借冒名的 DSH 页面接触其登录态。
 * 设备码只给发起方（64 bit 熵）已挡住主动伪造，这一次点击是链路里剩下的确认点。
 */

import { message } from "@fsdx/ui-spa/antd-static";
import { createFileRoute } from "@tanstack/react-router";
import { Alert, Button, Card, Space, Tag, Typography } from "antd";
import { useState } from "react";
import { ClientLoginForm } from "#/components/client";
import { useTranslation } from "#/components/providers";
import { getCurrentClientSFn } from "#/services/client-auth/client-auth.functions";
import { sfnUnwrap } from "#/utils/sfn-error";
import { approveBindSFn, inspectBindSFn } from "./-mods/bind.functions";

export const Route = createFileRoute("/bind/")({
	// 授权需要读取当前登录态（token 在浏览器本地），服务端渲染时拿不到，
	// 因此鉴权与数据加载都放在浏览器执行。
	// 未登录用户仍能看到设备信息（那部分是公开 SFn），并在本页直接登录。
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
			getCurrentClientSFn(),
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
	// 登录成功后就地由未登录态切到已登录态：不刷新页面（授权还没做完），
	// 只是让下面的分支渲染出「授权此设备」按钮。
	const [signedIn, setSignedIn] = useState(user !== null);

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
						<ClientLoginForm
							onSuccess={async () => {
								setSignedIn(true);
								// 登录即授权：用户的意图在打开这个链接时已经明确，
								// 不必再点一次（已登录用户走上面那次确认，原因见文件头注释）。
								await approve();
							}}
						/>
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
