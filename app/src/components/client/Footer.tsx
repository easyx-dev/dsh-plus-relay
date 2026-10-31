/**
 * 前台公共 Footer（antd 页面尾栏）
 * 导航链接通过 useTranslation 国际化
 */
import { Link } from "@tanstack/react-router";
import { Typography } from "antd";
import { ClientLogo } from "#/components/client";
import { useGlobalStore, useTranslation } from "#/components/providers";

export function Footer() {
	const year = new Date().getFullYear();
	const { t } = useTranslation();
	const { systemConfig } = useGlobalStore();
	const siteName = systemConfig?.site_name || "FSDX";

	return (
		<footer className="border-t border-border px-4 py-8">
			<div className="mx-auto flex max-w-5xl flex-col items-center gap-3 sm:flex-row sm:justify-between">
				<div className="flex items-center gap-2 text-sm font-medium">
					<ClientLogo height={28} />
					{siteName}
				</div>
				<nav className="flex flex-wrap items-center justify-center gap-4 text-sm">
					<Link to="/" className="hover:text-foreground">
						{t("首页")}
					</Link>
					<Link to="/devices" className="hover:text-foreground">
						{t("我的设备")}
					</Link>
				</nav>
				<Typography.Text type="secondary" className="text-xs">
					&copy; {year} {siteName}. All rights reserved.
				</Typography.Text>
			</div>
		</footer>
	);
}
