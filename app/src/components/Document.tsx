/**
 * 根路由 Document 外壳（两端统一）：antd 提供器 + 主题初始化 + 首屏样式
 * 管理端不注入全局 store（自身用 zustand）；前台注入国际化与系统配置。
 */

import { StyleProvider } from "@ant-design/cssinjs";
import { AntdStaticBridge, message } from "@fsdx/ui-spa/antd-static";
import type { ThemePreset } from "@fsdx/ui-spa/theme";
import { ClientOnly, HeadContent, Scripts } from "@tanstack/react-router";
import { App, ConfigProvider } from "antd";
import enUS from "antd/locale/en_US";
import zhCN from "antd/locale/zh_CN";
import { useEffect, useMemo, useRef } from "react";
import faviconUrl from "#/assets/favicon.svg?url";
import adminFaviconUrl from "#/assets/favicon-admin.svg?url";
import faviconDarkUrl from "#/assets/favicon-dark.svg?url";
import { Footer, Header, useClientAuth } from "#/components/client";
import { useGlobalStore } from "#/components/providers";
import { SfnErrorNotice } from "#/components/SfnErrorNotice";
import {
	setUserId,
	startRouteTracking,
	stopRouteTracking,
	init as trackInit,
} from "#/services/track/track";
import adminGlobalCss from "#/styles/admin.global.css?url";
import ssrGlobalCss from "#/styles/ssr.global.css?url";
import { ADMIN_THEME, CLIENT_THEME } from "#/theme/themes";
import { parseCustomHeadConfig } from "#/utils/custom-head";
import { registerSfnNotifier } from "#/utils/sfn-error";
import { AdminProvider } from "./admin/AdminProvider";

// 内联层声明锁定级联层顺序：若全局 CSS <link> 加载失败（混合/陈旧部署 404），antd 运行时注入的
// @layer antd 会成为首层而落到 preflight 之下、全部样式被重置覆盖；声明顺序须与 global.css 顶部一致。
const LAYER_ORDER_STYLE =
	"@layer properties, theme, base, antd, components, utilities;";

/**
 * 生成主题 init 脚本：storageKey 与 dataTheme 均从 themes.ts 注册表推导，
 * 避免脚本与注册表手工双写导致首帧主题静默失效。
 */
function buildThemeInitScript(preset: ThemePreset): string {
	return `(function(){try{var m=localStorage.getItem('${preset.storageKey}')||'auto';m=(m==='light'||m==='dark'||m==='auto')?m:'auto';var d=m==='auto'?window.matchMedia('(prefers-color-scheme: dark)').matches:m==='dark';var r=document.documentElement;r.setAttribute('data-theme',d?'${preset.dark.dataTheme}':'${preset.light.dataTheme}');r.style.colorScheme=d?'dark':'light'}catch(e){}})();`;
}

const ADMIN_THEME_INIT_SCRIPT = buildThemeInitScript(ADMIN_THEME);
const CLIENT_THEME_INIT_SCRIPT = buildThemeInitScript(CLIENT_THEME);

interface RootDocumentProps {
	children: React.ReactNode;
}

/**
 * 前台 antd 提供器：StyleProvider layer + ConfigProvider 主题 + 静态方法桥接
 * 前台整体在浏览器渲染（ClientOnly 包裹），antd 的运行时样式无需服务端抽取。
 */
function ClientAntdProvider({ children }: RootDocumentProps) {
	const { locale } = useGlobalStore();
	const { user, isLoading } = useClientAuth();
	const trackInitialized = useRef(false);

	// 注册前台错误提示器（antd message）：正面可读消息 + 可展开诊断详情
	useEffect(
		() =>
			registerSfnNotifier((info) => {
				message.error({ content: <SfnErrorNotice info={info} />, duration: 8 });
			}),
		[],
	);

	// 登录状态就绪后初始化追踪 SDK（仅一次），确保首次 PageView 携带正确的 userId
	useEffect(() => {
		if (isLoading || trackInitialized.current) return;
		trackInitialized.current = true;

		setUserId(user?.id);
		trackInit({ autoPageView: true });
		startRouteTracking();

		return () => {
			stopRouteTracking();
		};
	}, [isLoading, user?.id]);

	// 登录/退出时同步 userId 到追踪 SDK
	useEffect(() => {
		if (isLoading) return;
		setUserId(user?.id);
	}, [isLoading, user?.id]);

	const scheme = CLIENT_THEME.light;
	return (
		<StyleProvider layer>
			<ConfigProvider
				locale={locale === "en" ? enUS : zhCN}
				theme={{
					token: {
						colorPrimary: scheme.antdColorPrimary,
						colorInfo: scheme.antdColorPrimary,
						// 直角风格：与全局 CSS 的 --radius-* 归零保持一致
						borderRadius: 0,
					},
				}}
			>
				<App message={{ duration: 5 }} notification={{ duration: 5 }}>
					<AntdStaticBridge />
					{children}
				</App>
			</ConfigProvider>
		</StyleProvider>
	);
}

/** 前台外壳：客户端渲染 + 国际化 head 元信息 */
export function ClientRootDocument({ children }: RootDocumentProps) {
	const { locale, systemConfig } = useGlobalStore();
	const siteName = systemConfig?.site_name || "FSDX";

	// 自定义 head 配置：解析系统配置 JSON，按结构注入 meta/links/scripts/styles
	const customHead = useMemo(
		() => parseCustomHeadConfig(systemConfig?.custom_head_config),
		[systemConfig?.custom_head_config],
	);

	return (
		<html lang={locale} suppressHydrationWarning>
			<head>
				<script
					dangerouslySetInnerHTML={{ __html: CLIENT_THEME_INIT_SCRIPT }}
				/>
				<style dangerouslySetInnerHTML={{ __html: LAYER_ORDER_STYLE }} />
				<title>{siteName}</title>
				<link rel="stylesheet" href={ssrGlobalCss} />
				<link
					rel="icon"
					type="image/svg+xml"
					href={faviconUrl}
					media="(prefers-color-scheme: light)"
				/>
				<link
					rel="icon"
					type="image/svg+xml"
					href={faviconDarkUrl}
					media="(prefers-color-scheme: dark)"
				/>
				<link rel="manifest" href="/manifest.json" />
				<meta name="theme-color" content="#ffffff" />
				{systemConfig?.description && (
					<meta name="description" content={systemConfig.description} />
				)}
				{systemConfig?.keywords && (
					<meta name="keywords" content={systemConfig.keywords} />
				)}
				{customHead?.meta?.map((m, i) => (
					<meta key={i} {...m} />
				))}
				{customHead?.links?.map((l, i) => (
					<link key={i} {...l} />
				))}
				{customHead?.scripts?.map((s, i) => (
					<script key={i} {...s} />
				))}
				{customHead?.styles?.map((s, i) => (
					<style key={i} {...s} />
				))}
				<HeadContent />
			</head>
			<body className="font-sans antialiased flex min-h-screen flex-col">
				<ClientOnly>
					<ClientAntdProvider>
						<Header />
						<div className="flex-1">{children}</div>
						<Footer />
					</ClientAntdProvider>
				</ClientOnly>
				<Scripts />
			</body>
		</html>
	);
}

/** 管理端外壳：客户端渲染，集成主题管理与 antd ConfigProvider；不注入主题切换上下文之外的全局态 */
export function AdminRootDocument({
	children,
	siteName = "FSDX",
}: {
	children: React.ReactNode;
	siteName?: string;
}) {
	return (
		<html lang="zh-CN" suppressHydrationWarning>
			<head>
				<script dangerouslySetInnerHTML={{ __html: ADMIN_THEME_INIT_SCRIPT }} />
				<style dangerouslySetInnerHTML={{ __html: LAYER_ORDER_STYLE }} />
				<title>{`${siteName} 管理后台`}</title>
				<HeadContent />
				<link rel="stylesheet" href={adminGlobalCss} />
				<link rel="icon" type="image/svg+xml" href={adminFaviconUrl} />
				<meta name="theme-color" content="#ffffff" />
			</head>
			<body className="font-sans antialiased">
				<ClientOnly>
					<AdminProvider>{children}</AdminProvider>
				</ClientOnly>
				<Scripts />
			</body>
		</html>
	);
}
