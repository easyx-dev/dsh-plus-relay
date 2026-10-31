/**
 * 前台 Header 登录态 e2e：登录后用户信息与退出登录
 */

import { expect, test } from "../fixtures";

test.describe("前台 Header 登录态", () => {
	test("登录后显示用户名与退出入口", async ({ clientPage }) => {
		const header = clientPage.getByTestId("site-header");
		await expect(header).toContainText("client01");
		await expect(
			header.getByRole("button", { name: /client01/ }),
		).toBeVisible();
		await expect(header.getByRole("button", { name: "登录" })).toHaveCount(0);
	});

	test("退出登录后回到未登录态", async ({ clientPage }) => {
		const header = clientPage.getByTestId("site-header");
		await header.getByRole("button", { name: /client01/ }).click();
		await clientPage.getByRole("menuitem", { name: "退出登录" }).click();
		await expect(header.getByRole("button", { name: "登录" })).toBeVisible();
		await expect(header).not.toContainText("client01");
	});
});
