/**
 * 隧道设备表格列定义。
 *
 * 关键信息是「在线状态」与「能否立即止损」：前者决定设备是否可达，
 * 后者是设备吊销后唯一的补救手段（DSH 的 owner cookie 无吊销机制）。
 *
 * 操作列按 `TableOperate` 的真实 API 组合：
 *   - `Delete` 是内置确认的删除/吊销按钮（无 label，文案由 recordName 承载）
 *   - `More` 折叠低频操作（停用/启用、断开），避免操作列过宽
 */

import { DisconnectOutlined, PoweroffOutlined } from "@ant-design/icons";
import {
	actionsWidth,
	COLUMN_WIDTH,
	StatusTag,
	type StatusTagOption,
	TableOperate,
	type TableOperateMoreItem,
} from "@fsdx/ui-spa/table";
import { Space, Tag, Typography } from "antd";
import type { TunnelDeviceRow } from "#/services/tunnel/tunnel-admin.server";
import type { SortProps } from "#/utils/use-list-query";

/** 设备状态 → 展示。 */
const STATUS_OPTIONS: Record<string, StatusTagOption> = {
	active: { label: "已启用", tone: "success" },
	disabled: { label: "已停用", tone: "warning" },
	revoked: { label: "已吊销", tone: "danger" },
};

/** 在线状态 → 展示。 */
const ONLINE_OPTIONS: Record<string, StatusTagOption> = {
	true: { label: "在线", tone: "success" },
	false: { label: "离线", tone: "neutral" },
};

interface TunnelDeviceColumnsOptions {
	/** 列排序属性生成器（来自 useListQuery.sortProps） */
	readonly sortProps: (field: string) => SortProps;
	/** 停用/启用。 */
	readonly onToggleStatus: (record: TunnelDeviceRow) => Promise<void>;
	/** 立即断开在线隧道。 */
	readonly onDisconnect: (record: TunnelDeviceRow) => Promise<void>;
	/** 吊销设备。 */
	readonly onRevoke: (record: TunnelDeviceRow) => Promise<void>;
	/** 权限开关：无权限的操作置灰并提示（服务端 guard 仍为唯一权威）。 */
	readonly permissions: {
		readonly manage: boolean;
	};
}

const NO_MANAGE_PERMISSION = "无「管理隧道设备」权限";

export function tunnelDeviceColumns(options: TunnelDeviceColumnsOptions) {
	const { permissions } = options;

	/** 构造该行的低频操作项。 */
	const moreItems = (record: TunnelDeviceRow): TableOperateMoreItem[] => {
		const revoked = record.status === "revoked";
		return [
			{
				key: "disconnect",
				label: "立即断开",
				icon: <DisconnectOutlined />,
				// 断开只在在线时有意义；离线时置灰并说明原因，而不是隐藏。
				disabled: !permissions.manage || !record.online,
				disabledReason: permissions.manage
					? "该设备当前没有在线隧道"
					: NO_MANAGE_PERMISSION,
				onClick: () => {
					void options.onDisconnect(record);
				},
			},
			{
				key: "toggle",
				label: record.status === "active" ? "停用" : "启用",
				icon: <PoweroffOutlined />,
				disabled: !permissions.manage || revoked,
				disabledReason: permissions.manage
					? "已吊销的设备不可再启用"
					: NO_MANAGE_PERMISSION,
				onClick: () => {
					void options.onToggleStatus(record);
				},
			},
		];
	};

	return [
		{
			title: "设备名",
			dataIndex: "name",
			key: "name",
			width: COLUMN_WIDTH.shortText,
			...options.sortProps("name"),
		},
		{
			title: "归属用户",
			dataIndex: "ownerUsername",
			key: "ownerUsername",
			width: COLUMN_WIDTH.shortText,
			ellipsis: true,
			render: (value: string | null) =>
				value === null ? (
					<Tag>无主</Tag>
				) : (
					<Typography.Text>{value}</Typography.Text>
				),
		},
		{
			title: "设备入口",
			dataIndex: "id",
			key: "mount",
			width: COLUMN_WIDTH.text,
			render: (_value: string, record: TunnelDeviceRow) => {
				// 设备的唯一对外标识就是主键：relay 按 `/d/<id>/` 分流到该隧道。
				//
				// 用原生 <a> 而非 TanStack Router 的 <Link>：`/d/<id>/` 是**隧道路径**，
				// 由 Nitro 中间件处理，不属于前端路由表；用 <Link> 会被 Router 当作
				// 内部路由并触发一次无意义的客户端跳转。
				const mount = `/d/${record.id}/`;
				const online = record.online;
				return (
					<Space size={4}>
						{online ? (
							<a href={mount} target="_blank" rel="noreferrer">
								{mount}
							</a>
						) : (
							// 离线时点开只会得到 503，不如照常给出路径但标明不可用。
							<Typography.Text type="secondary" style={{ fontSize: 12 }}>
								<code>{mount}</code>
							</Typography.Text>
						)}
						<Typography.Text
							copyable={{ text: mount }}
							style={{ fontSize: 12 }}
						/>
					</Space>
				);
			},
		},
		{
			title: "状态",
			dataIndex: "status",
			key: "status",
			width: COLUMN_WIDTH.tag,
			...options.sortProps("status"),
			render: (value: string) => (
				<StatusTag value={value} options={STATUS_OPTIONS} />
			),
		},
		{
			title: "隧道",
			dataIndex: "online",
			key: "online",
			width: COLUMN_WIDTH.tag,
			render: (online: boolean, record: TunnelDeviceRow) => (
				<div className="flex flex-col gap-0.5">
					<StatusTag value={online} options={ONLINE_OPTIONS} />
					{online && record.connectedFrom !== null && (
						<Typography.Text type="secondary" className="text-xs">
							{record.connectedFrom}
						</Typography.Text>
					)}
				</div>
			),
		},
		{
			title: "最近接入",
			dataIndex: "lastSeenAt",
			key: "lastSeenAt",
			width: COLUMN_WIDTH.time,
			...options.sortProps("lastSeenAt"),
			valueType: "dateTimeMinute",
		},
		{
			title: "操作",
			key: "actions",
			fixed: "right" as const,
			// 弹性列：宽度为出现横向滚动时的按钮所需宽，大屏余宽归它
			width: actionsWidth("更多", "吊销"),
			elastic: true,
			render: (_: unknown, record: TunnelDeviceRow) => (
				<TableOperate>
					<TableOperate.More items={moreItems(record)} />
					<TableOperate.Delete
						recordName={`设备「${record.name}」`}
						disabled={!permissions.manage || record.status === "revoked"}
						disabledReason={
							permissions.manage ? "该设备已吊销" : NO_MANAGE_PERMISSION
						}
						onConfirm={() => options.onRevoke(record)}
					/>
				</TableOperate>
			),
		},
	];
}
