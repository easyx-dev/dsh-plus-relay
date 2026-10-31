/**
 * 错误边界组件：提供路由级异常的友好展示与完整日志记录
 * 不依赖 AuthProvider 等全局 Context，确保错误边界自身渲染稳定
 */

import {
	ArrowLeftOutlined,
	HomeOutlined,
	ReloadOutlined,
} from "@ant-design/icons";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { Link } from "@tanstack/react-router";
import { Button, Result, Typography } from "antd";
import { useEffect } from "react";
import { getDisplayErrorMessage } from "#/utils/error-utils";

/** 输出错误日志，服务端和客户端均不影响异常展示 */
function logError(error: unknown, context?: Record<string, unknown>) {
	try {
		const serializable = {
			name: error instanceof Error ? error.name : "UnknownError",
			message: error instanceof Error ? error.message : String(error),
			stack: error instanceof Error ? error.stack : undefined,
			...context,
			timestamp: new Date().toISOString(),
		};
		console.error("[ERROR BOUNDARY]", serializable);
	} catch {
		// 确保日志自身异常不中断错误边界
	}
}

/**
 * 默认错误回退组件
 * 用于 router.defaultErrorComponent 和各路由 errorComponent
 */
export function DefaultErrorFallback({
	error,
	reset,
	info,
}: ErrorComponentProps) {
	// 可展示文案：系统级错误为 null（不向终端用户透出技术细节），业务/校验错误展示服务端归一化文案
	const message = getDisplayErrorMessage(error);

	useEffect(() => {
		logError(error, { componentStack: info?.componentStack });
	}, [error, info?.componentStack]);

	return (
		<Result
			status="error"
			title="页面出错了"
			subTitle={
				message ? (
					<Typography.Text type="secondary" className="break-all">
						{message}
					</Typography.Text>
				) : undefined
			}
			extra={[
				reset ? (
					<Button key="retry" icon={<ReloadOutlined />} onClick={reset}>
						重试
					</Button>
				) : null,
				<Link key="home" to="/">
					<Button type="primary" icon={<HomeOutlined />}>
						返回首页
					</Button>
				</Link>,
			].filter(Boolean)}
		/>
	);
}

/**
 * 404 回退组件
 * 用于 router.defaultNotFoundComponent
 */
export function NotFoundFallback() {
	return (
		<Result
			status="404"
			title="404"
			subTitle="页面未找到"
			extra={[
				<Button
					key="back"
					icon={<ArrowLeftOutlined />}
					onClick={() => window.history.back()}
				>
					返回上页
				</Button>,
				<Link key="home" to="/">
					<Button type="primary" icon={<HomeOutlined />}>
						返回首页
					</Button>
				</Link>,
			]}
		/>
	);
}
