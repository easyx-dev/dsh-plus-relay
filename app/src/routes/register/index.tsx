/**
 * 客户端用户注册页面（TanStack Form + antd）
 * 集成图片验证码防护，禁用浏览器自动填充
 */

import { message } from "@fsdx/ui-spa/antd-static";
import { AutofillBlocker } from "@fsdx/ui-spa/form";
import { useForm } from "@tanstack/react-form";
import {
	createFileRoute,
	Link,
	redirect,
	useNavigate,
} from "@tanstack/react-router";
import { Button, Form, Input } from "antd";
import { AuthField, AuthPanel, CaptchaInput } from "#/components/client";
import { useTranslation } from "#/components/providers";
import { getCurrentClientSFn } from "#/services/client-auth/client-auth.functions";
import { track } from "#/services/track/track";
import { getDisplayErrorMessage } from "#/utils/error-utils";
import { sfnUnwrap } from "#/utils/sfn-error";
import { clientRegisterSFn } from "./-mods/register.functions";

/** 邮箱格式校验（与登录/找回密码页一致的就地规则，避免为一个正则引入表单库校验器） */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function RegisterError({ error }: { error: unknown }) {
	const { t } = useTranslation();
	return (
		<main className="flex flex-1 items-center justify-center px-4 py-8">
			<p className="text-sm text-destructive">
				{getDisplayErrorMessage(error) ?? t("加载失败，请稍后重试")}
			</p>
		</main>
	);
}

/** 字段错误文案：仅在用户已交互过时展示 */
function errorOf(meta: { isTouched: boolean; errors: unknown[] }) {
	return meta.isTouched ? meta.errors.join(", ") : undefined;
}

export const Route = createFileRoute("/register/")({
	// 登录态存浏览器本地（Authorization 头由前端注入），服务端渲染时拿不到：
	// 若在 SSR 期间跑 beforeLoad，已登录用户会被判为未登录而看不到重定向，
	// 因此本页的 beforeLoad 必须在浏览器执行（与 /devices、/bind 一致）。
	ssr: false,
	beforeLoad: async () => {
		const user = await getCurrentClientSFn();
		if (user) {
			throw redirect({ to: "/" });
		}
	},
	component: ClientRegisterPage,
	errorComponent: RegisterError,
});

function ClientRegisterPage() {
	const navigate = useNavigate();
	const { t } = useTranslation();

	const form = useForm({
		defaultValues: {
			username: "",
			email: "",
			password: "",
			captcha: "",
		},
		onSubmit: async ({ value }) => {
			const [result] = await sfnUnwrap(
				clientRegisterSFn({
					data: {
						username: value.username,
						email: value.email,
						password: value.password,
						captcha: value.captcha,
					},
				}),
			);
			if (!result) return;
			if (!result.success) {
				message.error(result.message || t("注册失败"));
				return;
			}
			message.success(t("注册成功"));
			track("Register", { form_name: "clientRegister" });
			track("FormSubmit", { form_name: "clientRegister" });
			navigate({ to: "/login" });
		},
	});

	return (
		<AuthPanel title={t("用户注册")}>
			<Form layout="vertical" onFinish={() => form.handleSubmit()}>
				<AutofillBlocker />
				<form.Field
					name="username"
					validators={{
						onChange: ({ value }) => (!value ? t("请输入用户名") : undefined),
					}}
				>
					{(field) => (
						<AuthField
							label={t("用户名")}
							htmlFor="username"
							error={errorOf(field.state.meta)}
						>
							<Input
								id={field.name}
								value={field.state.value}
								onBlur={field.handleBlur}
								onChange={(event) => field.handleChange(event.target.value)}
								autoComplete="off"
								autoFocus
							/>
						</AuthField>
					)}
				</form.Field>

				<form.Field
					name="email"
					validators={{
						onChange: ({ value }) => {
							if (!value) return t("请输入邮箱");
							if (!EMAIL_RE.test(value)) return t("邮箱格式不正确");
							return undefined;
						},
					}}
				>
					{(field) => (
						<AuthField
							label={t("邮箱")}
							htmlFor="email"
							error={errorOf(field.state.meta)}
						>
							<Input
								id={field.name}
								type="email"
								value={field.state.value}
								onBlur={field.handleBlur}
								onChange={(event) => field.handleChange(event.target.value)}
								autoComplete="off"
							/>
						</AuthField>
					)}
				</form.Field>

				{/* 邮箱验证码 + 图片验证码弹窗 */}
				<form.Field
					name="captcha"
					validators={{
						onChange: ({ value }) => {
							if (!value) return t("请输入验证码");
							if (value.length !== 6) return t("验证码为 6 位");
							return undefined;
						},
					}}
				>
					{(field) => (
						<AuthField
							label={t("邮箱验证码")}
							htmlFor="captcha"
							error={errorOf(field.state.meta)}
						>
							<form.Subscribe selector={(state) => state.values.email}>
								{(email) => (
									<CaptchaInput
										email={email}
										value={field.state.value}
										onChange={field.handleChange}
										onMessage={(msg) => {
											message.success(msg);
										}}
									/>
								)}
							</form.Subscribe>
						</AuthField>
					)}
				</form.Field>

				<form.Field
					name="password"
					validators={{
						onChange: ({ value }) => {
							if (!value) return t("请输入密码");
							if (value.length < 6) return t("密码至少 6 位");
							return undefined;
						},
					}}
				>
					{(field) => (
						<AuthField
							label={t("密码")}
							htmlFor="password"
							error={errorOf(field.state.meta)}
						>
							<Input.Password
								id={field.name}
								value={field.state.value}
								onBlur={field.handleBlur}
								onChange={(event) => field.handleChange(event.target.value)}
								autoComplete="new-password"
							/>
						</AuthField>
					)}
				</form.Field>

				<form.Subscribe>
					{(state) => (
						<Button
							type="primary"
							htmlType="submit"
							block
							className="mt-4"
							loading={state.isSubmitting}
							disabled={!state.canSubmit}
						>
							{state.isSubmitting ? t("注册中") : t("注册")}
						</Button>
					)}
				</form.Subscribe>
			</Form>

			<p className="mt-3 text-center text-sm">
				{t("已有账号？")}{" "}
				<Link
					to="/login"
					className="underline underline-offset-4 hover:text-foreground"
				>
					{t("立即登录")}
				</Link>
			</p>
		</AuthPanel>
	);
}
