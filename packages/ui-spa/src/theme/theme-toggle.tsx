/**
 * 主题切换按钮：三态循环（亮/暗/跟随系统），antd 实现
 * 需传入主题预设（storageKey 与亮暗两档，见 app 的 theme/themes.ts）
 */
import { Button } from "antd";
import { type ThemePreset, useThemeMode } from "./use-theme-mode";

interface ThemeToggleProps {
	/** 主题预设（ADMIN_THEME / CLIENT_THEME） */
	preset: ThemePreset;
}

export function ThemeToggle({ preset }: ThemeToggleProps) {
	const { mode, setMode } = useThemeMode(preset);

	function toggleMode() {
		const nextMode =
			mode === "light" ? "dark" : mode === "dark" ? "auto" : "light";
		setMode(nextMode);
	}

	const label =
		mode === "auto"
			? "主题：跟随系统，点击切换"
			: `主题：${mode === "dark" ? "暗色" : "亮色"}，点击切换`;

	return (
		<Button size="small" onClick={toggleMode} aria-label={label} title={label}>
			{mode === "auto" ? "Auto" : mode === "dark" ? "Dark" : "Light"}
		</Button>
	);
}
