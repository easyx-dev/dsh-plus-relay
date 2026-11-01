/**
 * 前台首页：relay 的公开落地页
 * 说明 relay 的用途并引导到管理端；设备访问统一从管理端的设备列表进入。
 */

import {
	ArrowRightOutlined,
	ClusterOutlined,
	LockOutlined,
	UserOutlined,
} from "@ant-design/icons";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Button, Card, Typography } from "antd";
import { useGlobalStore, useTranslation } from "#/components/providers";

export const Route = createFileRoute("/")({
	component: HomePage,
});

/** 能力说明：与 relay 实际承担的职责一一对应，不写未实现的能力 */
const FEATURES = [
	{
		icon: <ClusterOutlined />,
		label: "多设备并存",
		desc: "一台 relay 可同时承载多台目标机，按 /d/<设备ID>/ 路径区分。",
	},
	{
		icon: <LockOutlined />,
		label: "出站隧道",
		desc: "目标机主动连出，无需公网入站，也不改动机器所在网络。",
	},
	{
		icon: <UserOutlined />,
		label: "登录后授权",
		desc: "浏览器先过 relay 认证，登录管理端后即可访问该设备。",
	},
];

function HomePage() {
	const { t } = useTranslation();
	const { systemConfig } = useGlobalStore();
	const siteName = systemConfig?.site_name || "FSDX";

	return (
		<main className="mx-auto w-full max-w-4xl px-4 py-10 sm:py-16">
			<section className="text-center">
				<Typography.Title level={2}>{siteName}</Typography.Title>
				<Typography.Paragraph type="secondary" className="!mb-6">
					{t(
						"公网中继：把内网里的 DSH 安全地暴露到浏览器，只需目标机主动连出。",
					)}
				</Typography.Paragraph>
				<Link to="/admin">
					<Button type="primary" size="large" icon={<ArrowRightOutlined />}>
						{t("进入管理后台")}
					</Button>
				</Link>
			</section>

			<section className="mt-10 grid gap-4 sm:mt-14 sm:grid-cols-3">
				{FEATURES.map((feature) => (
					<Card key={feature.label} size="small">
						<div className="mb-2 text-xl text-primary">{feature.icon}</div>
						<Typography.Text strong>{t(feature.label)}</Typography.Text>
						<Typography.Paragraph
							type="secondary"
							className="!mb-0 !mt-1 !text-sm"
						>
							{t(feature.desc)}
						</Typography.Paragraph>
					</Card>
				))}
			</section>
		</main>
	);
}
