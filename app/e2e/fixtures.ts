/**
 * e2e 自定义 fixtures：后台登录态页面与唯一命名工具
 */

import { test as base, expect, type Page } from "@playwright/test";
import { ROOT_ADMIN } from "./helpers/db";

export { expect };

/**
 * 隐藏 dev 期 TanStack Devtools 的悬浮徽标。
 * 徽标 `position: fixed` 固定在右下角、z-index 99999，会盖住 Drawer 底部的主按钮
 * （如「保存」）导致点击被 Playwright 判为 pointer events 被拦截；其类名由 CSS Module
 * 生成（形如 `go350417626`）不稳定，故按内部图标的结构特征定位。
 */
const HIDE_DEVTOOLS_CSS = `button:has(img[alt="TanStack Devtools"]) { display: none !important; }`;

/** 生成带时间戳后缀的唯一标识，避免并行/重复运行数据冲突 */
export function uniqueName(prefix: string): string {
	return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
}

/** 跳转页面并等待客户端水合完成（SSR 页需等 React 挂载后再交互） */
export async function goto(page: Page, path: string): Promise<void> {
	await page.goto(path);
	await page.waitForLoadState("networkidle");
}

/** 后台 root 管理员登录（/admin/login） */
export async function adminLogin(page: Page): Promise<void> {
	await goto(page, "/admin/login");
	await page.locator("#admin-login-username").fill(ROOT_ADMIN.username);
	await page.locator("#admin-login-password").fill(ROOT_ADMIN.password);
	await page.locator("form button[type='submit']").click();
	// 等落到**登录后的页面**（隧道设备页）：不能用 startsWith("/admin")——
	// 登录页自身就满足该条件，会在点击生效前提前返回
	await page.waitForURL((url) => url.pathname === "/admin/devices");
}

/**
 * 扩展 test 对象：
 * - adminPage：已用 root 登录的后台页面
 * - hideDevtools（auto）：每个用例自动隐藏 devtools 悬浮徽标，避免遮挡页面右下角控件
 */
export const test = base.extend<{
	adminPage: Page;
	hideDevtools: undefined;
}>({
	hideDevtools: [
		async ({ page }, use) => {
			// 注入到 head：SPA 内部跳转不会重置，整条用例期间持续生效
			await page.addInitScript((css: string) => {
				const apply = () => {
					const style = document.createElement("style");
					style.textContent = css;
					document.head.append(style);
				};
				if (document.head) apply();
				else document.addEventListener("DOMContentLoaded", apply);
			}, HIDE_DEVTOOLS_CSS);
			await use(undefined);
		},
		{ auto: true },
	],
	adminPage: async ({ page }, use) => {
		await adminLogin(page);
		await use(page);
	},
});
