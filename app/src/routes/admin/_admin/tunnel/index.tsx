/**
 * 隧道设备管理页：列出全部设备（含归属用户）+ 停用/吊销/断开。
 *
 * 设备由**客户端用户在自己账号下自助绑定**（插件设置页 → 点登录 → relay 登录并授权），
 * 因此本页没有「签发注册码」：管理端的职责是「看得见全部设备」与「能止损」。
 * 客户端门户只列出自己名下的设备（见 `services/tunnel/tunnel-client.server.ts`）。
 */

import { ReloadOutlined } from "@ant-design/icons";
import { message } from "@fsdx/ui-spa/antd-static";
import { ProTable } from "@fsdx/ui-spa/table";
import { createFileRoute } from "@tanstack/react-router";
import { Button, Input, Select, Space } from "antd";
import type { ChangeEvent } from "react";
import { useCallback, useState } from "react";
import { AdminFilters, AdminListPage, useAdminAuth } from "#/components/admin";
import { ADMIN_PERMISSIONS } from "#/permissions/admin-permissions";
import type { TunnelDeviceRow } from "#/services/tunnel/tunnel-admin.server";
import { sfnUnwrap } from "#/utils/sfn-error";
import { useListQuery } from "#/utils/use-list-query";
import {
	disconnectTunnelSFn,
	getTunnelDevicesSFn,
	revokeTunnelDeviceSFn,
	setTunnelDeviceStatusSFn,
} from "./-mods/tunnel.functions";
import { tunnelDeviceColumns } from "./-mods/tunnelColumns";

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
			description="本 relay 上全部设备。设备由客户端用户在自己账号下绑定（目标机 DSH 设置 →「Relay 中继」→ 填域名 → 点「登录」）；管理员可停用、断开与吊销。设备密钥等价于那台机器的远程控制权，请谨慎操作。"
			extra={
				<Space>
					<Button icon={<ReloadOutlined />} onClick={() => void list.reload()}>
						刷新
					</Button>
				</Space>
			}
			filters={
				<AdminFilters onReset={handleReset}>
					<Input.Search
						placeholder="搜索设备名或归属用户..."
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
					emptyText: "暂无设备。在目标机的 DSH 设置页点「登录」即可接入。",
				}}
				onChange={list.onTableChange}
				pagination={list.pagination}
			/>
		</AdminListPage>
	);
}
