/**
 * 前台首页 e2e：门户落地页标题与能力卡片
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

	test("提供进入管理端的唯一入口", async ({ page }) => {
		await goto(page, "/");
		// 单人部署只有管理端一个入口；旧的「登录 / 注册」双按钮与设备门户已删除
		await expect(page.getByText("进入管理后台")).toBeVisible();
		await expect(page.getByText("进入我的设备")).toHaveCount(0);
	});

	test("能力卡片渲染三项", async ({ page }) => {
		await goto(page, "/");
		await expect(page.getByText("多设备并存")).toBeVisible();
		await expect(page.getByText("出站隧道")).toBeVisible();
		await expect(page.getByText("登录后授权")).toBeVisible();
	});
});
