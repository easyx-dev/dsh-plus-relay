/**
 * 国际化 Server Function 包装器：UI 翻译读取
 */

import { createServerFn } from "@tanstack/react-start";
import { getUITranslations } from "#/shared-services/i18n/i18n.server";
import { DEFAULT_LOCALE } from "#/shared-services/i18n/i18n.types";

/**
 * 获取当前请求的 locale 及对应翻译（从 requestMiddleware context 读取 Cookie locale）
 */
export const getLocaleBundleSFn = createServerFn({ method: "GET" }).handler(
	async ({ context }) => {
		// localeMiddleware 是请求链路首层中间件，正常情况下必然注入；缺省时回退默认语言，
		// 避免在类型层面为「中间件未生效」这种异常配置引入空值分支到所有调用方
		const locale = context?.locale ?? DEFAULT_LOCALE;
		const translations = await getUITranslations(locale);
		return { locale, translations };
	},
);
