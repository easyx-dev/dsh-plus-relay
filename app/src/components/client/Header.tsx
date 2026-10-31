/**
 * 前台公共 Header（antd，移动优先）
 * 集成国际化：语言切换按钮，中文作为翻译 key
 * 根据客户端登录状态显示用户名/退出或登录链接
 */

import {
	DownOutlined,
	LogoutOutlined,
	MenuOutlined,
	UserOutlined,
} from "@ant-design/icons";
import { ThemeToggle } from "@fsdx/ui-spa/theme";
import { ClientOnly, Link } from "@tanstack/react-router";
import { Button, Dropdown, type MenuProps } from "antd";
import { ClientLogo, useClientAuth } from "#/components/client";
import { useGlobalStore, useTranslation } from "#/components/providers";
import { track } from "#/services/track/track";
import {
	DEFAULT_LOCALE,
	LOCALE_COOKIE,
	SUPPORTED_LOCALES,
} from "#/shared-services/i18n/i18n.types";
import { CLIENT_THEME } from "#/theme/themes";

/** 导航项：路径用字面量联合，便于路由类型校验 */
const NAV_LINKS = [
	{ to: "/", label: "首页" },
	{ to: "/devices", label: "我的设备" },
] as const;

export function Header() {
	const { t, locale } = useTranslation();
	const { user, logout } = useClientAuth();
	const { systemConfig } = useGlobalStore();
	const siteName = systemConfig?.site_name || "FSDX";

	const handleLogout = async () => {
		track("Logout", {});
		await logout();
	};

	/** 语言切换：``cookieStore`` 由 requestMiddleware 写入，切换后整页重载生效 */
	const switchLocale = async () => {
		const stored = await cookieStore.get(LOCALE_COOKIE);
		const next =
			SUPPORTED_LOCALES.find((candidate) => candidate !== stored?.value) ??
			DEFAULT_LOCALE;
		await cookieStore.set(LOCALE_COOKIE, next);
		window.location.reload();
	};

	const userMenu: MenuProps["items"] = user
		? [
				{ key: "name", label: user.username, disabled: true },
				{ type: "divider" },
				{ key: "logout", label: t("退出登录"), icon: <LogoutOutlined /> },
			]
		: undefined;

	return (
		<header
			data-testid="site-header"
			className="sticky top-0 z-50 border-b border-border bg-background/80 px-4 backdrop-blur-lg"
		>
			<nav className="mx-auto flex max-w-5xl items-center gap-2 py-3">
				<div className="flex min-w-0 flex-1 items-center">
					<Link
						to="/"
						className="flex shrink-0 items-center gap-2 no-underline"
					>
						<ClientLogo height={32} />
						<span className="truncate text-base font-semibold text-foreground">
							{siteName}
						</span>
					</Link>
				</div>

				<div className="hidden items-center gap-1 sm:flex">
					{NAV_LINKS.map((link) => (
						<Link key={link.to} to={link.to}>
							<Button type="text">{t(link.label)}</Button>
						</Link>
					))}
				</div>

				<div className="flex min-w-0 flex-1 items-center justify-end gap-1 sm:gap-2">
					<ClientOnly>
						<Button
							size="small"
							onClick={() => void switchLocale()}
							title={t("切换语言")}
						>
							{locale === "zh" ? "EN" : "中文"}
						</Button>
					</ClientOnly>

					{user ? (
						<Dropdown
							menu={{
								items: userMenu,
								onClick: ({ key }) => {
									if (key === "logout") void handleLogout();
								},
							}}
						>
							<Button icon={<UserOutlined />}>
								{user.username}
								<DownOutlined />
							</Button>
						</Dropdown>
					) : (
						<Link to="/login">
							<Button type="text">{t("登录")}</Button>
						</Link>
					)}

					<ThemeToggle preset={CLIENT_THEME} />

					<Dropdown
						menu={{
							items: NAV_LINKS.map((link) => ({
								key: link.to,
								label: <Link to={link.to}>{t(link.label)}</Link>,
							})),
						}}
						className="sm:hidden"
					>
						<Button type="text" icon={<MenuOutlined />} aria-label="切换菜单" />
					</Dropdown>
				</div>
			</nav>
		</header>
	);
}
