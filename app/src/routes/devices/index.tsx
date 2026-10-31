/**
 * 客户端门户「我的设备」：列出当前账号名下的设备，并进入其 DSH 页面。
 *
 * ## 进入设备为什么要先换票据
 *
 * 点「访问」不是直接跳 `/d/<id>/`：那一跳要加载 DSH 自己的页面与 mux
 * WebSocket，浏览器无法为它们附加 `Authorization` 头（见
 * `#/utils/client-token` 的说明）。因此先经 `issueDeviceTicketSFn` 换一张
 * **一次性**票据，再由 relay 兑换成只对该设备有效的传输凭据。
 *
 * 这也是「访问」按钮对离线设备禁用而不是给出错误页的原因：票据换得到，
 * 但隧道不在线时 relay 只会回 503，提前拦住体验更好。
 */

import { message, modal } from "@fsdx/ui-spa/antd-static";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { Button, Card, Space, Tag, Typography } from "antd";
import { useState } from "react";
import { useTranslation } from "#/components/providers";
import { getCurrentClientSFn } from "#/services/client-auth/client-auth.functions";
import { sfnUnwrap } from "#/utils/sfn-error";
import { issueDeviceTicketSFn } from "./-mods/device-ticket.functions";
import { listMyDevicesSFn, unbindMyDeviceSFn } from "./-mods/devices.functions";

export const Route = createFileRoute("/devices/")({
	// 登录态存在浏览器本地，服务端渲染时拿不到（`Authorization` 头由前端注入），
	// 因此 beforeLoad/loader 必须在浏览器执行，否则已登录用户会被误判为未登录。
	ssr: false,
	beforeLoad: async () => {
		const user = await getCurrentClientSFn();
		if (!user) throw redirect({ to: "/login" });
		return { user };
	},
	loader: async () => await listMyDevicesSFn(),
	component: DevicesPage,
});

/** 设备状态 → 展示文案与 Tag 颜色。 */
const STATUS_LABELS: Record<string, { text: string; color: string }> = {
	active: { text: "正常", color: "green" },
	disabled: { text: "已停用", color: "default" },
	revoked: { text: "已吊销", color: "red" },
};

/**
 * 格式化「最后在线」。
 *
 * 用相对时间而非绝对时刻：这个列表的用途是「挑一台在用的机器」，
 * 「3 分钟前」比「2026-10-21 10:52」更能直接回答那个问题。
 *
 * @param value - 服务端返回的时间（可能是 ISO 串或 null）。
 * @returns 可读文案。
 */
function formatLastSeen(value: string | Date | null): string {
	if (value === null || value === undefined) return "从未连接";
	const date = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(date.getTime())) return "未知";
	const diffMs = Date.now() - date.getTime();
	const minutes = Math.floor(diffMs / 60_000);
	if (minutes < 1) return "刚刚";
	if (minutes < 60) return `${String(minutes)} 分钟前`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${String(hours)} 小时前`;
	const days = Math.floor(hours / 24);
	return `${String(days)} 天前`;
}

function DevicesPage() {
	const { user } = Route.useRouteContext();
	const loaderData = Route.useLoaderData();
	const { t } = useTranslation();

	// 列表由 loader 提供初值，之后在客户端按操作结果局部更新，避免整页重新加载。
	const [devices, setDevices] = useState(loaderData.devices);
	const [busyId, setBusyId] = useState<string | null>(null);

	/** 进入某台设备：换一次性票据后跳转。 */
	async function openDevice(deviceId: string): Promise<void> {
		setBusyId(deviceId);
		try {
			const [result] = await sfnUnwrap(
				issueDeviceTicketSFn({ data: { deviceId } }),
			);
			if (!result?.success || result.url === undefined) {
				message.error(result?.message ?? t("无法进入设备"));
				return;
			}
			window.location.assign(result.url);
		} finally {
			setBusyId(null);
		}
	}

	/** 解绑：软删除后从列表移除。 */
	async function unbindDevice(deviceId: string, name: string): Promise<void> {
		modal.confirm({
			title: `确定解绑「${name}」？`,
			content: "解绑后该设备需要重新绑定才能访问。",
			onOk: async () => {
				setBusyId(deviceId);
				try {
					const [result] = await sfnUnwrap(
						unbindMyDeviceSFn({ data: { deviceId } }),
					);
					if (!result?.success) {
						message.error(result?.message ?? t("解绑失败"));
						return;
					}
					setDevices((previous) =>
						previous.filter((device) => device.id !== deviceId),
					);
					message.success(t("已解绑"));
				} finally {
					setBusyId(null);
				}
			},
		});
	}

	return (
		<main className="mx-auto w-full max-w-3xl px-4 py-8">
			<div className="mb-6">
				<Typography.Title level={4} className="!mb-1">
					{t("我的设备")}
				</Typography.Title>
				<Typography.Text type="secondary">
					{t("已登录：")}
					{user?.username ?? ""}
				</Typography.Text>
				<Typography.Paragraph type="secondary" className="!mb-0 !mt-1 !text-xs">
					{t("只显示你账号下的设备。其他账号绑定的机器不会出现在这里。")}
				</Typography.Paragraph>
			</div>

			{devices.length === 0 ? (
				<Card>
					<Typography.Text strong>{t("还没有绑定设备")}</Typography.Text>
					<Typography.Paragraph
						type="secondary"
						className="!mb-0 !mt-2 !text-sm"
					>
						{t(
							"在目标机的 DSH 设置里打开「Relay 中继」，填入本 relay 的域名并点击「登录」，在弹出的页面里登录并确认授权后，设备就会出现在这里。",
						)}
					</Typography.Paragraph>
				</Card>
			) : (
				<Space direction="vertical" size={12} className="w-full">
					{devices.map((device) => {
						const status = STATUS_LABELS[device.status] ?? {
							text: device.status,
							color: "default",
						};
						const usable = device.online && device.status === "active";
						return (
							<Card key={device.id} size="small">
								<div className="flex flex-wrap items-center justify-between gap-3">
									<div className="min-w-0">
										<Space size={8} wrap>
											<Typography.Text strong>{device.name}</Typography.Text>
											<Tag color={device.online ? "green" : "default"}>
												{device.online ? t("在线") : t("离线")}
											</Tag>
											{device.status !== "active" ? (
												<Tag color={status.color}>{status.text}</Tag>
											) : null}
										</Space>
										<Typography.Paragraph
											type="secondary"
											className="!mb-0 !mt-1 !text-xs"
										>
											{[device.platform, device.dshVersion]
												.filter(Boolean)
												.join(" · ") || t("未上报平台信息")}
											{" · "}
											{t("最后在线：")}
											{formatLastSeen(device.lastSeenAt)}
										</Typography.Paragraph>
									</div>
									<Space size={8}>
										<Button
											type="primary"
											disabled={!usable || busyId === device.id}
											onClick={() => void openDevice(device.id)}
											title={usable ? undefined : t("设备离线或已停用")}
										>
											{t("访问")}
										</Button>
										<Button
											disabled={busyId === device.id}
											onClick={() => void unbindDevice(device.id, device.name)}
										>
											{t("解绑")}
										</Button>
									</Space>
								</div>
							</Card>
						);
					})}
				</Space>
			)}
		</main>
	);
}
