# 方案 A 第一阶段验收

2026-12-22，本地 Node.js 24.13.0、pnpm 10.30.3、SQLite、临时 PostgreSQL 17.12。使用模拟文本、假模型和本机回环网络。项目与官网独立。

| 验收对象 | 本轮结果 | 复验入口 |
| --- | --- | --- |
| 类型检查和构建 | 通过 | `pnpm typecheck`、`pnpm build` |
| 离线示例 | 提取两条待办。草稿等待时未写入，重开数据库批准并重复提交后只有一条 | `pnpm demo` |
| 全套自动化测试 | 44 项通过，0 项失败、0 项跳过。含 6 项费用、5 项 HTTP、6 项存储、8 项模型、4 项跨进程、15 项运行时 | 使用临时专用 TEST_DATABASE_URL 运行 `pnpm test`。未设置时跳过 3 项 PostgreSQL 测试 |
| 持久化和写入结果不明 | SQLite、PostgreSQL 分别验证等待时退出进程，重启后继续审批。写入后用 SIGKILL 终止进程，重启核对时只有一次写入记录，重复批准被拦截 | [进程测试](../tests/restart.test.ts)和[工作进程](../tests/worker.ts) |
| 真实本机 HTTP 服务 | 使用 PostgreSQL 保存任务与检查点，模拟下游写入 SQLite。重启后读到相同待审快照，发起人审批返回 403，两个并发审批返回 200 和 409，重复事件复用任务，模拟库只有一条草稿 | [HTTP 启动示例](../README.md#试用-http-服务)，配合临时 PostgreSQL、两个不同令牌和相同请求键 |
| 独立二次开发 | 临时生成 sample-agent，重复生成未覆盖文件，通过文件清单检查、离线安装、测试和演示。使用随机本机端口验证 401、200、重复请求复用与服务退出 | `pnpm verify:starter` |
| 边界复核 | 领取写入时资料版本改变会返回 STALE_ACTION，步数不足不会卡在待审，超时的复核回调恢复后不会补写。修复后独立复测通过 | [运行时回归测试](../tests/runtime.test.ts) |

本次没有调用外部付费模型。真实 LangChain 客户端使用模拟 HTTP 响应验证协议。生产供应商兼容性、费用账单、客户身份系统、业务准确率、真实下游幂等、容器构建、负载和备份回滚演练均需在目标环境另验。第一阶段符合本地开发与离线交付的验收要求。

## 第二阶段 · 企业微信渠道

2026-12-22，本地 Node.js 24.13.0、pnpm 10.30.3、SQLite 和临时 PostgreSQL 17.12。以虚构成员、模拟模型和本机回环验证，未连接真实企业。

| 验收对象 | 结果与复验方式 |
| --- | --- |
| 类型与回归 | `pnpm typecheck` 通过。指定临时 TEST_DATABASE_URL 执行 `pnpm test`，61 项通过，0 失败，0 跳过。未提供测试库时跳过 4 项 |
| 渠道 | [渠道测试](../tests/channels.test.ts)覆盖会话追问、追加、重置、隔离、过期、消息去重、重启审批、撤权和失败补发。另用 PostgreSQL 验证渠道入队、去重和重开连接后续接 |
| 企微 | [适配器测试](../tests/wecom.test.ts)覆盖帧解析、群聊前缀、成员白名单、卡片、长内容降级、连接状态和模拟 Webhook 回执 |
| 官方 SDK | 构建后执行 [verify-wecom.mjs](../scripts/verify-wecom.mjs)，官方 SDK 1.0.7 连接本机模拟 WebSocket。群消息和批准事件各投递两遍，群里没有待审内容，模拟库只写一条 |
| 独立交付 | [生成器验收脚本](../scripts/verify-starter.mjs)在临时目录通过文件与覆盖保护检查、离线安装、测试、原演示、企微离线演示和 HTTP 回环 |
| 运行边界 | 机器人未配置时启动失败，离线演示无需密钥。真实账号推送权限、审批卡片在客户端的显示与点击、群机器人实际投递、线上模型及容器部署未验收。详见[企微接入清单](wecom.md) |

## 行业只读助手与五层接入

本机验证使用虚构材料，未导入真实订单和员工账号。本版不包含 Hermes。实现及应用范围见[行业接入指南](industry-starter.md)。

| 项目 | 验证结果 |
| --- | --- |
| 主仓库 | Node 24.13.0、pnpm 10.30.3，类型检查通过。使用私有目录中的临时 PostgreSQL 17.12 和 SQLite 运行 `pnpm test`，67 项通过，无失败或跳过。企微官方 SDK 本机回环通过 |
| 行业配置 | [行业测试](../tests/assistant.test.ts)验证自定义维修工单、非法配置、无权调用、原文行号、多值、模型错误及回放统计。真实 LangChain 客户端配合模拟模型响应 |
| 独立项目 | `pnpm verify:starter` 验证通用、货代、制造和零售四个独立工程的生成、覆盖保护、离线安装、测试、演示、企微模拟、HTTP 认证与去重。三个行业工程另通过样本回放、MCP 初始化、工具发现、工具调用与非法参数测试 |
| 开源组件 | OpenClaw 2026.12.18 的本地 Agent 通过 MCP 调用生成的货代助手。Activepieces 的 HTTP 节点 0.13.8 两次提交同一事件复用原任务。两条链路输出字段、值、状态和行号一致。使用 Node 24.24.0，OpenClaw 的模型端为本地脚本，Kit 使用离线提取 |
| 浏览器 | Playwright Core 1.64.1 和无头 Chrome 在断网合成页面上读取指定字段，校验区域截图尺寸。订单错配、撤权和缺少页面元素均停止读取 |

### 可选的组件复验

使用独立的临时依赖目录，避免客户配置和模型密钥进入测试。先按[行业接入指南](industry-starter.md)生成并构建未修改的货代样例。下面的命令在底座目录执行，Node 须同时满足 OpenClaw 与 Kit 的要求。

```sh
pnpm build
PROBE="$(mktemp -d)"
npm install --prefix "$PROBE" --no-save --ignore-scripts openclaw@2026.12.18 @activepieces/piece-http@0.13.8 playwright-core@1.64.1
node scripts/verify-platforms.mjs ../freight-assistant "$PROBE/node_modules/openclaw/openclaw.mjs" "$PROBE"
node scripts/verify-browser.mjs "$PROBE"
```

[平台验证](../scripts/verify-platforms.mjs)使用独立 OpenClaw 配置和本地回环端口，不连接真实企微。[浏览器验证](../scripts/verify-browser.mjs)需要本机安装 Chrome。未验证真实模型准确率、真实消息送达、客户 ERP 权限、完整 Activepieces 平台、原生桌面控制及容器部署。上线前分别验收。

## 自主规划与长期记忆

2026-12-25，在 Node.js 24.13.0、pnpm 10.30.3 下通过 `pnpm typecheck`。使用 SQLite 和本机临时 PostgreSQL 17.12 执行 `pnpm test`，共 84 项通过，0 失败，0 跳过。未设置 TEST_DATABASE_URL 时跳过 5 项 PostgreSQL 测试。

| 验收对象 | 结果 |
| --- | --- |
| [规划循环](../tests/planning.test.ts) | 根据观测选择第二个工具，检查授权、重复调用、轮数、重试、超时、取消、整轮上下文大小、累计费用和 token。真实 LangChain 客户端配合本地模拟响应验证 jsonSchema 和 functionCalling |
| [偏好与摘要](../tests/memory.test.ts) | 项目、成员、Agent 版本和渠道隔离，按会话召回、裁剪、到期及清除。SQLite 与 PostgreSQL 分别关闭重开，拒绝的提案不参与召回，批准后只执行一次，审批恢复未重复查询或生成 |
| [接入与交付](../scripts/verify-starter.mjs) | `pnpm verify:starter` 在通用、货代、制造和零售四个独立工程通过测试、`pnpm demo:react`、原有演示和 HTTP 回环。三个行业模板另通过样本回放与 MCP 检查。主仓库 `pnpm verify:wecom` 通过官方 SDK 本机回环 |

会议室示例使用离线模型。未连接付费模型、真实企业微信或业务系统。实际规划质量、业务校验覆盖度、供应商费用和客户数据留存政策须在上线前另行验收。
