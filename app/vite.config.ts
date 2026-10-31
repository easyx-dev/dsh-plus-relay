import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import tailwindcss from "@tailwindcss/vite";
import { devtools } from "@tanstack/devtools-vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { nitro } from "nitro/vite";
import { defineConfig, type PluginOption } from "vite";

/** 应用版本号（来自 app/package.json，构建时注入 __APP_VERSION__） */
const appVersion = (
	JSON.parse(
		readFileSync(new URL("./package.json", import.meta.url), "utf8"),
	) as { version: string }
).version;

const config = defineConfig({
	resolve: { tsconfigPaths: true },
	// 资源与路由都在根：relay 自己占根，设备流量只占 `/d/<id>`。
	//
	// 历史教训：曾把 base 设成 `/dsh_relay/`，而 Nitro 只在根提供静态资源，
	// 导致生产构建下管理页资源全 404（白屏）。现在没有前缀，base 必须保持 `/`。
	base: "/",
	server: {
		// Vite dev 默认只允许 localhost 访问，其它 Host 一律 403：
		//   Blocked request. This host ("...") is not allowed.
		// 内网穿透/反向代理会让请求带着**公开域名**到达（Host: dsh.frp.ali.ajax.red），
		// 因此必须显式放行，否则隧道还没连上就被 Vite 挡在门外。
		//
		// 允许的来源（逗号分隔，也可用 RELAY_DEV_ALLOWED_HOSTS 覆盖）：
		//   - 生产/测试域名
		//   - 本机回环（本地直接访问）
		allowedHosts: (
			process.env.RELAY_DEV_ALLOWED_HOSTS ??
			"dsh.frp.ali.ajax.red,.localhost,localhost,127.0.0.1,[::1]"
		)
			.split(",")
			.map((h) => h.trim())
			.filter((h) => h !== ""),
	},
	define: {
		__APP_VERSION__: JSON.stringify(appVersion),
	},
	plugins: [
		devtools(),
		tailwindcss(),
		tanstackStart({
			router: {
				routeFileIgnorePattern: "\\.(functions|server|schemas)\\.ts$|__tests__",
			},
			importProtection: {
				client: {
					// 服务端专属依赖：客户端误引即构建失败（captcha 引擎等服务端文件依赖 opentype.js + Buffer）；
					// node:crypto 覆盖「中间件经 start.ts 同时进入客户端模块图」这类误引（浏览器侧只会拿到会抛错的空壳）
					specifiers: ["bcryptjs", "drizzle-orm", "opentype.js", "node:crypto"],
				},
			},
		}),
		viteReact(),
		// Nitro 仅负责打包，server.ts 由 Nitro 自动检测作为 server entry。
		// - serverDir 打开目录扫描，让 app/server/middleware 与 app/server/plugins
		//   生效（隧道 HTTP 回灌、强制 HTTPS、HSTS、WebSocket 分发都在这里）；
		//   Nitro 不注册任何文件路由，升级分发由 middleware/websocket.ts 完成。
		// - features.websocket 打开 CrossWS 运行时支持，隧道端点依赖 peer.send 等能力。
		nitro({
			features: { websocket: true },
			serverDir: "./server",
		}),
		// 修复：Vite dev server 在 Sec-Fetch-Dest: image 时会将路由当作静态资源拦截，
		// 导致 <img> 标签加载图片返回 404。此插件在 Vite 内部中间件之前移除该请求头
		secFetchDestImageFix(),
	],
});

/** 开发环境修复：移除 Sec-Fetch-Dest: image 避免 Vite 内部中间件拦截 */
function secFetchDestImageFix(): PluginOption {
	return {
		name: "sec-fetch-dest-image-fix",
		configureServer(server) {
			server.middlewares.stack.unshift({
				route: "",
				handle: (
					req: IncomingMessage,
					_res: ServerResponse,
					next: () => void,
				) => {
					if (req.headers["sec-fetch-dest"] === "image") {
						delete req.headers["sec-fetch-dest"];
					}
					next();
				},
			} as never);
		},
	};
}

export default config;
