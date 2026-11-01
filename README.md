# dsh-plus-relay

公网侧 relay：把内网里的 DSH 经**出站隧道**暴露给浏览器，并自带一套 antd 管理端（设备、用户、角色、配置、文件、日志、埋点）。

基于 TanStack Start 构建：管理端在 `/admin`（antd），`/` 是公开落地页；页面都在浏览器渲染。单人部署，管理端账号即设备归属人，只有一套认证。

## 技术栈

TanStack Start · React 19 · TypeScript · SQLite（node:sqlite）+ Drizzle ORM · Ant Design 6 · Tailwind CSS 4 · i18next · JWT + bcryptjs · Pino · Vite · Biome · Vitest

> 各技术版本号以 [AGENTS.md](AGENTS.md) 技术栈表为准。

## 快速开始

```bash
# 安装依赖
pnpm install

# 配置环境变量（位于 app/ 下）
cp app/.env.example app/.env
# 编辑 app/.env 填写 DATABASE_URL（SQLite 文件路径，默认 ./data/data.db）和 JWT_SECRET

# 生成并运行数据库迁移
pnpm db:generate
pnpm db:migrate

# 启动开发服务器（端口 7788）
pnpm dev
```

首次部署访问 `/admin`，系统自动跳转到初始化页面。

## 两端入口

| 端 | 入口 | UI | 渲染模式 |
|----|------|-----|---------|
| 管理端 | `/admin`（设备列表在 `/admin/devices`） | Ant Design | 浏览器渲染 |
| 公开页 | `/`、`/bind` | Ant Design + Tailwind | 浏览器渲染 |
| 隧道流量 | `/d/<设备ID>/` | 被穿透的 DSH 自己 | 由 DSH 决定 |

> relay 自己占根路径，设备流量只占 `/d/<设备ID>/`；没有 basepath，也没有 `RELAY_ADMIN_BASE`。旧的 `/dsh_relay/**` 链接会 301/308 跳到新地址（保留一个版本）。

## 命令

常用开发命令如下，完整命令表（含 `pnpm e2e`、`pnpm db:pull`、`pnpm lint:fix` 等）见 [AGENTS.md](AGENTS.md)：

| 命令 | 说明 |
|------|------|
| `pnpm dev` | 启动开发服务器 |
| `pnpm build` | 生产构建 |
| `pnpm preview` | 预览生产构建 |
| `pnpm test` | 运行测试 |
| `pnpm check` | TypeScript + Biome 检查 |
| `pnpm lint` | Biome 检查 |
| `pnpm lint:fix` | Biome 自动修复 |
| `pnpm format` | Biome 格式化 |
| `pnpm db:generate` | 生成数据库迁移文件 |
| `pnpm db:migrate` | 运行数据库迁移 |
| `pnpm db:studio` | 启动 Drizzle Studio |

## 子包文档

单仓库多包（pnpm workspace），`app/` 为应用包，`packages/*` 为被源码直引的库包：

| 包 | 说明 |
|----|------|
| [@fsdx/lib](packages/lib/README.md) | 纯逻辑库：同构纯工具（ms/export/cn/match-permission/date-format）+ 通用非单例基础设施（cache/semaphore/task-manager/batch-writer/storage 契约），无 React |
| [@fsdx/ui-spa](packages/ui-spa/README.md) | antd 组件库（表格/上传/编辑器/表单辅助/主题/静态方法桥接），antd 单实例 |

> `@easyx/image-toolkit` 仅以**服务端根入口**用于上传时的魔数嗅探与尺寸解析；图片编辑功能已移除。

## 文档

| 文档 | 说明 |
|------|------|
| [架构总览](docs/architecture-overview.md) | 系统分层架构、数据流、路由体系 |
| [数据库设计](docs/database-design.md) | 表清单（以 `src/db/schema/` 为准）、ER 图、列命名约定、约束汇总 |
| [认证与权限](docs/auth-permission-model.md) | 双用户体系、RBAC、JWT、中间件链路 |
| [缓存体系](docs/cache-system.md) | MemoryCache 设计、缓存实例清单（以代码为准，部分位 `src/services/`、部分位 `src/shared-services/`）、生命周期 |
| [管理端设计规范](docs/admin-design.md) | 页头三段式、筛选落点、列宽预算、操作列、弹窗与抽屉、表单、状态与反馈、分析页（规则本体见 `.agents/skills/admin-design`） |
| [国际化](docs/i18n.md) | UI 翻译模型、语言检测链路、缓存与写路径 |
| [事件埋点](docs/event-tracking.md) | 客户端 SDK、服务端校验、缓冲写入、查询分析 |
| [部署运维](docs/deployment-ops.md) | 启动流程、定时任务、日志、优雅关闭 |
| [项目生态与衍生协同](docs/project-ecosystem.md) | 基座模板定位、衍生项目双向同步、命名面收敛、回灌净化 |
| [文档体系架构](docs/documentation-architecture.md) | 文档角色/边界、事实 SSOT、引用图、维护规则 |

## 开发约定

详见 [AGENTS.md](AGENTS.md)。
