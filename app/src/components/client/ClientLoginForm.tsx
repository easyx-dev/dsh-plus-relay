/**
 * 客户端账号登录表单：`/login` 页与设备授权页共用。
 *
 * 抽出来的原因：授权页需要在**同一个页面**里完成「登录 + 授权」——
 * 原先未登录用户被送去 `/login?redirect=…`，登录完再跳回来，多一次往返且
 * 目的地容易丢。两处若各写一份表单，字段校验与埋点就会漂移。
 *
 * 组件只负责「拿到 token 并写入本地」这件事之后的收尾交给 `onSuccess`：
 * 登录页用它做跳转，授权页用它立即调授权接口。
 */

import { message } from "@fsdx/ui-spa/antd-static";
import { AutofillBlocker } from "@fsdx/ui-spa/form";
import { useForm } from "@tanstack/react-form";
import { Button, Form, Input } from "antd";
import { useTranslation } from "#/components/providers";
import { clientLoginSFn } from "#/services/client-auth/client-auth.login.functions";
import { track } from "#/services/track/track";
import { writeClientToken } from "#/utils/client-token";
import { sfnUnwrap } from "#/utils/sfn-error";
import { AuthField } from "./AuthPanel";
import { useClientAuth } from "./ClientAuthProvider";

export interface ClientLoginFormProps {
	/**
	 * 登录成功后的收尾（已写入 token 并刷新了全局登录态）。
	 *
	 * 抛出的错误不再额外提示——调用方通常已经用 message 说明了自己的语义。
	 */
	onSuccess?: () => void | Promise<void>;
}

/** 字段错误文案：仅在用户已交互过时展示。 */
function errorOf(meta: { isTouched: boolean; errors: unknown[] }) {
	return meta.isTouched ? meta.errors.join(", ") : undefined;
}

export function ClientLoginForm({ onSuccess }: ClientLoginFormProps) {
	const { t } = useTranslation();
	const { refetch } = useClientAuth();

	const form = useForm({
		defaultValues: { username: "", password: "" },
		onSubmit: async ({ value }) => {
			const [result] = await sfnUnwrap(clientLoginSFn({ data: value }));
			if (!result) return;
			if (!result.success) {
				message.error(result.message || t("登录失败"));
				return;
			}
			// 登录态存本地：之后所有同源请求由 installClientAuthFetch 自动带上
			// Authorization: Bearer（不设 cookie）。
			if (result.token !== undefined && result.token !== "") {
				writeClientToken(result.token);
			}
			// 刷新全局登录态，避免 Header 等组件仍显示未登录
			refetch();
			track("Login", { form_name: "clientLogin" });
			track("FormSubmit", { form_name: "clientLogin" });
			await onSuccess?.();
		},
	});

	return (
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
						htmlFor="client-login-username"
						error={errorOf(field.state.meta)}
					>
						<Input
							id="client-login-username"
							value={field.state.value}
							onBlur={field.handleBlur}
							onChange={(event) => field.handleChange(event.target.value)}
							autoFocus
						/>
					</AuthField>
				)}
			</form.Field>

			<form.Field
				name="password"
				validators={{
					onChange: ({ value }) => (!value ? t("请输入密码") : undefined),
				}}
			>
				{(field) => (
					<AuthField
						label={t("密码")}
						htmlFor="client-login-password"
						error={errorOf(field.state.meta)}
					>
						<Input.Password
							id="client-login-password"
							value={field.state.value}
							onBlur={field.handleBlur}
							onChange={(event) => field.handleChange(event.target.value)}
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
						{state.isSubmitting ? t("登录中") : t("登录")}
					</Button>
				)}
			</form.Subscribe>
		</Form>
	);
}
