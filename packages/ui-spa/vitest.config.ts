/**
 * Vitest 测试配置：ui-spa 包独立跑测试
 * 表格域的列宽预算与档位为纯函数；主题 hook 测试通过 @vitest-environment jsdom 逐文件声明，
 * localStorage/sessionStorage 由 src/test-setup.ts 绑定回 jsdom。
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["src/**/*.test.{ts,tsx}"],
		setupFiles: ["./src/test-setup.ts"],
	},
});
