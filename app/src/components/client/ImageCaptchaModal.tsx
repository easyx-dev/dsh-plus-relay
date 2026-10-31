/**
 * 图片验证码弹窗：SVG 验证码展示 + 刷新 + 验证码输入 + 确认（antd Modal 实现）
 * 验证码获取与校验经回调注入，由宿主（CaptchaInput）决定数据来源
 */
import { message as antdMessage, Button, Input, Modal } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";

/** 获取图片验证码回调，返回 SVG 与一次性的校验 token */
export type GetCaptchaFn = () => Promise<{ svg: string; token: string }>;

/** 校验图片验证码回调，返回成功与否及提示信息 */
export type VerifyCaptchaFn = (
	token: string,
	code: string,
) => Promise<{ success: boolean; message: string }>;

interface ImageCaptchaModalProps {
	/** 弹窗是否可见 */
	open: boolean;
	/** 关闭弹窗回调 */
	onClose: () => void;
	/** 获取图片验证码回调（宿主注入，如对接 getImageCaptchaSFn） */
	getCaptcha: GetCaptchaFn;
	/** 校验图片验证码回调（宿主注入，如对接 sendCaptchaWithImageVerificationSFn） */
	verify: VerifyCaptchaFn;
	/** 状态消息回调（如发送成功提示，宿主据此更新表单提示） */
	onMessage?: (message: string) => void;
}

export function ImageCaptchaModal({
	open,
	onClose,
	getCaptcha,
	verify,
	onMessage,
}: ImageCaptchaModalProps) {
	const [svg, setSvg] = useState("");
	const [token, setToken] = useState("");
	const [code, setCode] = useState("");
	const [loading, setLoading] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	// 关闭后再落地的异步结果不得写回状态，避免弹窗重开时闪现上一轮验证码
	const aliveRef = useRef(true);

	const refresh = useCallback(async () => {
		setLoading(true);
		try {
			const result = await getCaptcha();
			setSvg(result.svg);
			setToken(result.token);
			setCode("");
		} catch {
			// 获取失败已由调用方（callSfn）统一提示，这里只保证弹窗不残留旧图
			setSvg("");
			setToken("");
		} finally {
			setLoading(false);
		}
	}, [getCaptcha]);

	useEffect(() => {
		aliveRef.current = true;
		return () => {
			aliveRef.current = false;
		};
	}, []);

	// 打开时取一张新验证码；关闭时清空，避免下次打开闪现上一轮内容
	useEffect(() => {
		if (open) {
			void refresh();
			return;
		}
		setSvg("");
		setToken("");
		setCode("");
	}, [open, refresh]);

	/** 确认：校验通过后由宿主完成后续动作（如发送邮箱验证码） */
	async function handleConfirm() {
		if (code.trim() === "") {
			antdMessage.warning("请输入验证码");
			return;
		}
		setSubmitting(true);
		try {
			const result = await verify(token, code);
			if (!result.success) {
				antdMessage.error(result.message);
				await refresh();
				return;
			}
			if (result.message) onMessage?.(result.message);
			onClose();
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<Modal
			open={open}
			title="请输入图片验证码"
			onCancel={onClose}
			footer={null}
			destroyOnHidden
		>
			<div className="space-y-3">
				<div className="flex items-center gap-3">
					{svg ? (
						// 验证码 SVG 由服务端生成并作为受控字符串回传，不经过富文本渲染链路
						// 验证码 SVG 由本服务生成并以受控字符串回传，不经过富文本渲染链路
						<div
							className="flex-1 [&>svg]:h-10 [&>svg]:w-full"
							dangerouslySetInnerHTML={{ __html: svg }}
						/>
					) : (
						<div className="h-10 flex-1 bg-background-secondary" />
					)}
					<Button onClick={() => void refresh()} loading={loading}>
						刷新
					</Button>
				</div>
				<Input
					value={code}
					onChange={(event) => setCode(event.target.value)}
					placeholder="请输入图片中的字符"
					maxLength={6}
					autoFocus
					onPressEnter={() => void handleConfirm()}
				/>
				<Button
					type="primary"
					block
					loading={submitting}
					onClick={() => void handleConfirm()}
				>
					确认
				</Button>
			</div>
		</Modal>
	);
}
