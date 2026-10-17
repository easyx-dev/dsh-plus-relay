/**
 * 隧道设备管理页：设备列表 + 签发注册码 + 停用/吊销/断开。
 *
 * 这是 relay 的管理入口里**唯一与安全直接相关**的页面：每个设备代表一台
 * 被授权通过隧道接入的机器，而设备密钥等价于那台机器的远程控制权。
 * 因此：
 *   - 注册码明文只显示一次（服务层只存哈希）
 *   - 「立即断开」是唯一能即时止损的操作
 */

import { PlusOutlined, ReloadOutlined } from "@ant-design/icons";
import { message } from "@fsdx/ui-spa/antd-static";
import { ProTable, withDisabledReason } from "@fsdx/ui-spa/table";
import { createFileRoute } from "@tanstack/react-router";
import {
	Alert,
	Button,
	Form,
	Input,
	InputNumber,
	Select,
	Space,
	Tag,
	Typography,
} from "antd";
import type { ChangeEvent } from "react";
import { useCallback, useState } from "react";
import {
	AdminFilters,
	AdminFormModal,
	AdminListPage,
	FORM_MODAL_WIDTH,
	useAdminAuth,
} from "#/components/admin";
import { ADMIN_PERMISSIONS } from "#/permissions/admin-permissions";
import type { TunnelDeviceRow } from "#/services/tunnel/tunnel-admin.server";
import { callSfn, sfnUnwrap } from "#/utils/sfn-error";
import { useListQuery } from "#/utils/use-list-query";
import {
	disconnectTunnelSFn,
	getTunnelDevicesSFn,
	issueEnrollCodeSFn,
	revokeTunnelDeviceSFn,
	setTunnelDeviceStatusSFn,
} from "./-mods/tunnel.functions";
import { tunnelDeviceColumns } from "./-mods/tunnelColumns";

const NO_ENROLL_PERMISSION = "无「签发设备注册码」权限";

/** 列表筛选条件 */
interface TunnelDeviceFilters {
	keyword?: string;
	status?: "active" | "disabled" | "revoked";
}

export const Route = createFileRoute("/admin/_admin/tunnel/")({
	component: TunnelDevicesPage,
	loader: async () => getTunnelDevicesSFn({ data: {} }),
});

function TunnelDevicesPage() {
	const initialData = Route.useLoaderData();
	const { hasPermission } = useAdminAuth();
	const [keyword, setKeyword] = useState("");
	const [status, setStatus] =
		useState<TunnelDeviceFilters["status"]>(undefined);
	const [enrollOpen, setEnrollOpen] = useState(false);
	const [enrolling, setEnrolling] = useState(false);
	const [issued, setIssued] = useState<
		| {
				code: string;
				expiresAt: string;
				publicHost: string;
				expectedName: string;
		  }
		| undefined
	>();
	const [form] = Form.useForm();

	const list = useListQuery<TunnelDeviceRow, TunnelDeviceFilters>({
		initial: initialData,
		initialFilters: { keyword: undefined, status: undefined },
		errorMessage: "加载设备列表失败",
		fetcher: useCallback(
			({ page, pageSize, sortField, sortOrder, filters }) =>
				getTunnelDevicesSFn({
					data: {
						page,
						pageSize,
						sortField,
						sortOrder,
						keyword: filters.keyword,
						status: filters.status,
					},
				}),
			[],
		),
	});

	const canEnroll = hasPermission(ADMIN_PERMISSIONS.TUNNEL_ENROLL);
	const canManage = hasPermission(ADMIN_PERMISSIONS.TUNNEL_MANAGE);

	/** 关键词/状态搜索（回到第一页） */
	const handleSearch = () => {
		list.applyFilters({ keyword: keyword.trim() || undefined, status });
	};

	const handleReset = () => {
		setKeyword("");
		setStatus(undefined);
		list.applyFilters({ keyword: undefined, status: undefined });
	};

	/** 打开签发注册码弹窗 */
	const handleOpenEnroll = () => {
		setIssued(undefined);
		form.resetFields();
		form.setFieldsValue({ ttlMinutes: 15 });
		setEnrollOpen(true);
	};

	const handleIssue = async () => {
		try {
			const values = await form.validateFields();
			setEnrolling(true);
			const result = await callSfn(issueEnrollCodeSFn({ data: values }));
			setIssued(result);
			message.success("注册码已生成");
		} catch {
			// 表单校验由 antd 提示，SFn 失败由 callSfn 统一提示
		} finally {
			setEnrolling(false);
		}
	};

	/** 停用 / 启用 */
	const handleToggleStatus = async (record: TunnelDeviceRow) => {
		const next = record.status === "active" ? "disabled" : "active";
		const [, err] = await sfnUnwrap(
			setTunnelDeviceStatusSFn({ data: { id: record.id, status: next } }),
			{ error: next === "disabled" ? "停用失败" : "启用失败" },
		);
		if (err) return;
		message.success(
			next === "disabled" ? "设备已停用并断开隧道" : "设备已启用",
		);
		await list.reload();
	};

	/** 立即断开 */
	const handleDisconnect = async (record: TunnelDeviceRow) => {
		const [, err] = await sfnUnwrap(
			disconnectTunnelSFn({ data: { id: record.id } }),
			{
				error: "断开失败",
			},
		);
		if (err) return;
		message.success("已断开隧道");
		await list.reload();
	};

	/** 吊销 */
	const handleRevoke = async (record: TunnelDeviceRow) => {
		const [, err] = await sfnUnwrap(
			revokeTunnelDeviceSFn({ data: { id: record.id } }),
			{
				error: "吊销失败",
			},
		);
		if (err) return;
		message.success("设备已吊销");
		await list.reload();
	};

	const columns = tunnelDeviceColumns({
		sortProps: list.sortProps,
		onToggleStatus: handleToggleStatus,
		onDisconnect: handleDisconnect,
		onRevoke: handleRevoke,
		permissions: { manage: canManage },
	});

	return (
		<AdminListPage
			title="隧道设备"
			description="管理被授权通过隧道接入本 relay 的机器。每个设备密钥等价于那台机器的远程控制权，请谨慎签发。"
			extra={
				<Space>
					<Button icon={<ReloadOutlined />} onClick={() => void list.reload()}>
						刷新
					</Button>
					{withDisabledReason(
						<Button
							type="primary"
							icon={<PlusOutlined />}
							disabled={!canEnroll}
							onClick={handleOpenEnroll}
						>
							签发注册码
						</Button>,
						!canEnroll,
						NO_ENROLL_PERMISSION,
					)}
				</Space>
			}
			filters={
				<AdminFilters onReset={handleReset}>
					<Input.Search
						placeholder="搜索设备名或公开域名..."
						value={keyword}
						onChange={(e: ChangeEvent<HTMLInputElement>) =>
							setKeyword(e.target.value)
						}
						onSearch={handleSearch}
						allowClear
						style={{ width: 240 }}
					/>
					<Select
						placeholder="全部状态"
						value={status}
						onChange={(value) => setStatus(value)}
						allowClear
						style={{ width: 140 }}
						options={[
							{ value: "active", label: "已启用" },
							{ value: "disabled", label: "已停用" },
							{ value: "revoked", label: "已吊销" },
						]}
					/>
				</AdminFilters>
			}
		>
			<ProTable
				dataSource={list.data.records}
				columns={columns}
				rowKey="id"
				loading={list.loading}
				locale={{
					emptyText: "暂无设备。点击「签发注册码」为第一台机器接入授权。",
				}}
				onChange={list.onTableChange}
				pagination={list.pagination}
			/>

			{/* 签发注册码弹窗 */}
			<AdminFormModal
				title={issued === undefined ? "签发设备注册码" : "注册码已生成"}
				open={enrollOpen}
				onClose={() => setEnrollOpen(false)}
				onOk={issued === undefined ? handleIssue : () => setEnrollOpen(false)}
				okText={issued === undefined ? "生成" : "完成"}
				submitting={enrolling}
				width={FORM_MODAL_WIDTH.wide}
			>
				{issued === undefined ? (
					<>
						<Alert
							type="info"
							showIcon
							style={{ marginBottom: 16 }}
							message="注册码一次性、短时有效"
							description="在目标机上用它换取长期设备密钥。注册码可安全地放进目标机的配置里，用完即废。"
						/>
						<Form form={form} layout="vertical">
							<Form.Item
								name="expectedName"
								label="设备名"
								rules={[{ required: true, message: "请输入设备名" }]}
							>
								<Input placeholder="如：home-server" maxLength={100} />
							</Form.Item>
							<Form.Item
								name="publicHost"
								label="公开域名"
								extra="浏览器通过这个域名访问该设备。必须同时写进目标机 DSH 的 trustedHosts，否则 /api 会返回 403。"
								rules={[
									{ required: true, message: "请输入公开域名" },
									{
										pattern: /^[a-z0-9.-]+(:\d{1,5})?$/i,
										message: "必须是不含协议与路径的裸 host 或 host:port",
									},
								]}
							>
								<Input placeholder="如：dev.example.com" maxLength={253} />
							</Form.Item>
							<Form.Item
								name="ttlMinutes"
								label="有效期（分钟）"
								rules={[{ required: true, message: "请输入有效期" }]}
							>
								<InputNumber min={1} max={1440} style={{ width: "100%" }} />
							</Form.Item>
						</Form>
					</>
				) : (
					<>
						<Alert
							type="warning"
							showIcon
							style={{ marginBottom: 16 }}
							message="请立即复制：离开本页后无法再次查看"
							description="relay 只保存注册码的哈希，无法还原明文。"
						/>
						<Typography.Paragraph copyable={{ text: issued.code }}>
							<Typography.Text code style={{ fontSize: 14 }}>
								{issued.code}
							</Typography.Text>
						</Typography.Paragraph>
						<Typography.Paragraph type="secondary">
							设备名：<Tag>{issued.expectedName}</Tag> 公开域名：
							<Tag>{issued.publicHost}</Tag> 过期时间：
							{new Date(issued.expiresAt).toLocaleString()}
						</Typography.Paragraph>
						<Typography.Paragraph>
							把它写进目标机的插件配置：
							<Typography.Text code>
								{`{ enrollCode: "${issued.code}" }`}
							</Typography.Text>
						</Typography.Paragraph>
					</>
				)}
			</AdminFormModal>
		</AdminListPage>
	);
}
