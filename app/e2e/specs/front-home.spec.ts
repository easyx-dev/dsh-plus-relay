/**
 * 前台首页 e2e：门户落地页标题、能力卡片与 Header 布局
 * 站点名来自 system_config.site_name 预置值（默认 FSDX），不写死 relay 品牌名
 */

import { expect, goto, test } from "../fixtures";

/** 预置站点名（src/shared-services/config/config.presets.ts 的 site_name 默认值） */
const SITE_NAME = "FSDX";

test.describe("前台首页", () => {
	test("HTML 骨架包含站点标题（外壳 SSR）", async ({ request }) => {
		const res = await request.get("/");
		expect(res.ok()).toBeTruthy();
		const html = await res.text();
		expect(html).toContain(SITE_NAME);
	});

	test("Hero 区标题与副标题可见", async ({ page }) => {
		await goto(page, "/");
		await expect(page.getByRole("heading", { name: SITE_NAME })).toBeVisible();
		await expect(
			page.getByText("公网中继：把内网里的 DSH 安全地暴露到浏览器"),
		).toBeVisible();
	});

	test("未登录时展示登录与注册入口", async ({ page }) => {
		await goto(page, "/");
		// antd Button 渲染为 <button>，外层 Link 才是 <a>：按可见文案断言，不绑定标签语义
		await expect(page.getByText("进入我的设备")).toHaveCount(0);
		// antd 会在两个 CJK 字符间插入空格（渲染为「登 录」），故用正则匹配
		await expect(
			page.locator("main").getByRole("button", { name: /登\s*录/ }),
		).toBeVisible();
		await expect(
			page.locator("main").getByRole("button", { name: /注\s*册/ }),
		).toBeVisible();
	});

	test("能力卡片渲染三项", async ({ page }) => {
		await goto(page, "/");
		await expect(page.getByText("多设备并存")).toBeVisible();
		await expect(page.getByText("出站隧道")).toBeVisible();
		await expect(page.getByText("登录后授权")).toBeVisible();
	});

	test("Header 渲染站点名与语言切换", async ({ page }) => {
		await goto(page, "/");
		const header = page.getByTestId("site-header");
		await expect(header).toContainText(SITE_NAME);
		await expect(header.getByRole("button", { name: "EN" })).toBeVisible();
	});

	test("未登录状态 Header 显示登录入口", async ({ page }) => {
		await goto(page, "/");
		await expect(
			page.getByTestId("site-header").getByRole("link", { name: "登录" }),
		).toBeVisible();
	});
});
