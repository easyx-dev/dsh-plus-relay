/**
 * 邮箱验证码组件（app 业务壳）：验证码输入 + 获取验证码按钮（弹窗图片验证码）
 * 图片验证码弹窗在本目录的 ImageCaptchaModal，此处注入项目 SFn 与消息回调
 */
import { Button, Input } from "antd";
import { useCallback, useState } from "react";
import {
	getImageCaptchaSFn,
	sendCaptchaWithImageVerificationSFn,
} from "#/services/captcha/captcha.functions";
import { callSfn } from "#/utils/sfn-error";
import { ImageCaptchaModal } from "./ImageCaptchaModal";

interface CaptchaInputProps {
	/** 邮箱地址 */
	email: string;
	/** 邮箱验证码值 */
	value: string;
	/** 邮箱验证码变化回调 */
	onChange: (value: string) => void;
	/** 消息回调 */
	onMessage: (msg: string) => void;
}

export function CaptchaInput({
	email,
	value,
	onChange,
	onMessage,
}: CaptchaInputProps) {
	const [modalOpen, setModalOpen] = useState(false);

	/** 获取图片验证码（svg + token）：失败由 callSfn 统一提示 */
	const getCaptcha = useCallback(async () => {
		return callSfn(getImageCaptchaSFn());
	}, []);

	/** 校验图片验证码并发送邮箱验证码 */
	const verify = useCallback(
		async (token: string, code: string) => {
			if (!email) {
				return { success: false, message: "请先输入邮箱" };
			}
			return callSfn(
				sendCaptchaWithImageVerificationSFn({
					data: { email, imageToken: token, imageCode: code },
				}),
			);
		},
		[email],
	);

	return (
		<>
			<div className="flex gap-2">
				<Input
					value={value}
					onChange={(event) => onChange(event.target.value)}
					placeholder="邮箱验证码"
					maxLength={6}
					autoComplete="off"
					aria-label="邮箱验证码"
				/>
				<Button onClick={() => setModalOpen(true)}>获取验证码</Button>
			</div>

			<ImageCaptchaModal
				open={modalOpen}
				onClose={() => setModalOpen(false)}
				getCaptcha={getCaptcha}
				verify={verify}
				onMessage={onMessage}
			/>
		</>
	);
}
