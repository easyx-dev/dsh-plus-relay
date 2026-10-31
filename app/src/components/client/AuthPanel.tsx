/**
 * 前台认证页统一外壳：居中卡片 + 居中标题 + 字段行（登录 / 注册 / 忘记密码共用）
 * 字段行只负责标签与错误提示布局，控件由调用方传入（antd Input / CaptchaInput）
 */
import { Card, Typography } from "antd";
import type { ReactNode } from "react";

interface AuthPanelProps {
	/** 卡片标题 */
	title: string;
	children: ReactNode;
}

export function AuthPanel({ title, children }: AuthPanelProps) {
	return (
		<main className="flex flex-1 items-center justify-center px-4 py-8">
			<Card className="w-full max-w-sm">
				<Typography.Title level={4} className="text-center">
					{title}
				</Typography.Title>
				{children}
			</Card>
		</main>
	);
}

interface AuthFieldProps {
	/** 标签文案 */
	label: string;
	/** 关联的控件 id */
	htmlFor: string;
	/** 已触发的校验错误（无则不渲染） */
	error?: string;
	children: ReactNode;
}

export function AuthField({ label, htmlFor, error, children }: AuthFieldProps) {
	return (
		<div className="space-y-1.5">
			<label htmlFor={htmlFor} className="text-sm font-medium">
				{label}
			</label>
			{children}
			{error ? <p className="text-xs text-destructive">{error}</p> : null}
		</div>
	);
}
