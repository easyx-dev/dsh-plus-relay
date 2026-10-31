/**
 * 客户端用户登录页面（TanStack Form + antd）
 *
 * 表单本体已抽到 `#/components/client/ClientLoginForm`——设备授权页要在同一个页面里
 * 做「登录 + 授权」，两处必须共用同一份字段校验与埋点。
 */

import {
	createFileRoute,
	Link,
	redirect,
	useNavigate,
} from "@tanstack/react-router";
import { AuthPanel, ClientLoginForm } from "#/components/client";
import { useTranslation } from "#/components/providers";
import { getCurrentClientSFn } from "#/services/client-auth/client-auth.functions";
import { getDisplayErrorMessage } from "#/utils/error-utils";
import { type LoginRedirect, parseLoginRedirect } from "#/utils/login-redirect";

function LoginError({ error }: { error: unknown }) {
	const { t } = useTranslation();
	return (
		<main className="flex flex-1 items-center justify-center px-4 py-8">
			<p className="text-sm text-destructive">
				{getDisplayErrorMessage(error) ?? t("加载失败，请稍后重试")}
			</p>
		</main>
	);
}

export const Route = createFileRoute("/login/")({
	// redirect 由隧道中间件在「未登录访问 /d/<id>/」时带上，也由授权页在
	// 「未登录需先登录」时带上；登录后回到原处，而不是丢到默认首页。
	// 校验复用与设备门户同一条规则（拒绝 //host 这类站外跳转）。
	// 登录态存浏览器本地（Authorization 头由前端注入），服务端渲染时拿不到：
	// 若在 SSR 期间跑 beforeLoad，已登录用户会被判为未登录而看不到重定向，
	// 因此本页的 beforeLoad 必须在浏览器执行（与 /devices、/bind 一致）。
	ssr: false,
	validateSearch: (search: Record<string, unknown>): LoginRedirect =>
		parseLoginRedirect(search.redirect),
	beforeLoad: async () => {
		const user = await getCurrentClientSFn();
		if (user) throw redirect({ to: "/devices" });
	},
	component: ClientLoginPage,
	errorComponent: LoginError,
});

function ClientLoginPage() {
	const navigate = useNavigate();
	const { redirect: redirectTo } = Route.useSearch();
	const { t } = useTranslation();

	return (
		<AuthPanel title={t("用户登录")}>
			<ClientLoginForm
				onSuccess={() => {
					if (redirectTo !== undefined) navigate({ to: redirectTo });
					else navigate({ to: "/devices" });
				}}
			/>

			<div className="mt-3 space-y-1 text-center text-sm">
				<div>
					<Link
						to="/forgot-password"
						className="underline underline-offset-4 hover:text-foreground"
					>
						{t("忘记密码？")}
					</Link>
				</div>
				<div>
					{t("还没有账号？")}{" "}
					<Link
						to="/register"
						className="underline underline-offset-4 hover:text-foreground"
					>
						{t("立即注册")}
					</Link>
				</div>
			</div>
		</AuthPanel>
	);
}
