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

## RAG 知识库

2026-12-28，Node.js 24.13.0、pnpm 10.30.3。类型检查和构建通过。使用 SQLite 与独立的本机 PostgreSQL 17.12 运行 `pnpm test`，97 项通过，0 失败，0 跳过。其中 [RAG 专项测试](../tests/rag.test.ts) 13 项。未设置 TEST_DATABASE_URL 时全套跳过 6 项 PostgreSQL 测试。

| 验收对象 | 本轮结果 |
| --- | --- |
| 检索与引用 | 验证中文、英文、重叠分块、Unicode 偏移、混合排序、文档替换与删除。拒绝缺失、重复、伪造和超出实际发送范围的引用。证据不足时可拒答 |
| 权限和恢复 | 验证项目与 Agent 版本隔离、读写分权、撤权和群聊私发。SQLite 与 PostgreSQL 分别重开后核对出处，批准未变更提案只执行一次，资料更新或删除后停止写入 |
| 生成与记忆 | 单次生成和 ReAct 均验证引用。失效摘要不再召回，超预算、向量异常及超时均停止生成。Chat Completions 和 Embeddings 协议使用本地模拟响应 |
| 交付 | `pnpm verify:starter` 通过通用、货代、制造和零售四个独立工程的离线安装、测试、RAG 及原有演示和 HTTP 回环，三个行业工程还通过样本回放和 MCP 验证。企微官方 SDK 本机回环通过 |

`pnpm demo:rag` 在虚构手册中查到差旅报销期限为 10 个工作日，会议室需提前一个工作日预订。停车场问题未命中，生成调用次数为 0。未使用客户文档、真实企业账号或外部付费模型。真实检索质量、模型答案的业务正确性和大规模数据性能仍需另验。

## 检索重排、Trace、记忆增强与工作台

2026-12-28，Node.js 24.13.0、pnpm 10.30.3。主项目和独立工作台均通过类型检查和构建。SQLite 与临时 PostgreSQL 17.12 运行 `pnpm test`，105 项通过，0 失败，0 跳过。临时数据库已停止并清理。

| 验收项 | 结果 |
| --- | --- |
| 重排和链路 | 覆盖授权、扩大候选池、编号映射、重复或缺失编号、版本变化、超时和预算。记录模型、工具重试、重复计划、审批重启及失败步骤。远端重排与向量接口使用模拟响应 |
| 记忆 | 覆盖安全字段选择、摘要去重、字节限制、旧摘要检索、偏好隔离、向量计量和语义去重。语义去重只改变发给模型的上下文 |
| 评测 | 离线基线 12/12。两款 Qwen 模型均通过本机 llama.cpp 完成整套评测，见[实测报告](benchmark.md)。另用离线 JSON 验证自定义报告读取 |
| 工作台 | 根目录先运行 `pnpm build`。子目录安装后执行 `pnpm --dir workbench build` 和 `pnpm --dir workbench verify`。Playwright Core 驱动本机无头 Chrome，通过 1360×960 和 390×844 视口的任务筛选、对话框退出、偏好持久化、物流工具调用、摘要清空、文档新增检索删除、来源失效、评测明细与页面宽度检查。拒绝跨站写请求。未使用实体手机 |
| 工程交付 | `pnpm verify:starter` 通过通用、货代、制造和零售独立工程验证。生成项目包含运行时、Trace 和 RAG 示例，工作台与对比评测留在主仓库。`pnpm verify:wecom` 通过官方 SDK 本机回环，没有连接真实企业 |

## 轻量防刷与日预算

2026-12-30，Node.js 24.13.0、pnpm 10.30.3。主项目类型检查和构建通过。SQLite 与临时 PostgreSQL 17.12 执行 `pnpm test`，120 项通过，0 失败，0 跳过。临时数据库已停止并清理。

- [防护测试](../tests/protection.test.ts)覆盖个人限流与释放、共享身份、重复任务、跨日与跨项目计费、预警、无效响应、额度检查期间撤权、记账异常、双连接并发及重启。日额度耗尽后仍可审批、做本地检索。企微被限流或超预算后，追问可接续上一次成功的内容。
- `pnpm verify:starter` 通过通用、货代、制造、零售四个独立项目。另用模拟的本机 Chat Completions 服务验证两个独立 MCP 进程及一次同项目行业评测，共触发 1 次模型请求。SQLite 只留 1 行消费汇总，任务表为空。
- `pnpm verify:wecom` 通过企微官方 SDK 本机回环。`pnpm benchmark` 离线基线 12/12。工作台通过类型检查、构建以及 Chrome 桌面和手机视口回归。

### 正常请求的额外耗时

主仓库执行 `pnpm build && node scripts/verify-protection.mjs`。设置专用的 `TEST_DATABASE_URL` 可同时验证 PostgreSQL。使用真实 ChatOpenAI 客户端和本地模拟响应，每种存储先预热 50 对，再交替顺序执行 500 对单轮任务。两组都保留原有全局限制。实验组同时启用成员限流、单任务 token 和金额上限、项目日预算。每对模型请求体完全相同，各调用 1 次，回答相同，模拟响应均报告输入 32、输出 12 token。

| 最终复测 | 关闭新增防护 P95 | 开启新增防护 P95 | 每对耗时差的 P95 |
| --- | ---: | ---: | ---: |
| 本机 SQLite 文件 | 3.387 ms | 4.816 ms | 1.996 ms |
| 本机 PostgreSQL | 0.603 ms | 0.827 ms | 0.368 ms |

先对每一对计算开启耗时减去关闭耗时，再取第 95 百分位。两种存储均满足本机新增耗时低于 5 ms 的目标。结果包含本机读写和协议处理，未测远程数据库、多轮并发负载、真实企业或付费模型服务。线上延迟和实际费用需在部署环境与供应商账单中复核。

## Multi-Agent 协作

2026-12-31，本机 Node.js 24.13.0、pnpm 10.30.3，主仓库类型检查和构建通过。使用 SQLite 和临时 PostgreSQL 17.12 执行 `pnpm test`，132 项通过，0 失败，0 跳过。其中 [12 项协作测试](../tests/collaboration.test.ts)覆盖以下场景。

| 范围 | 已验证的行为 |
| --- | --- |
| 分解、分工与汇总 | 预检完整分工，拒绝空计划、漏项、重复、非法参数和越权角色。角色只收到自己的输入和工具，汇总可结合固定资料、记忆及带引用的知识库 |
| 执行与费用保护 | 角色不可跨用工具。撤权、子任务失败、无效汇总、取消和超时都会停止执行。预留后续步骤，累计 token、日额度和上下文字节上限生效 |
| 审批与隐私 | SQLite 与 PostgreSQL 分别关闭重开运行时和存储。重复请求不重新分工，审批使用同一份汇总，重复批准被拦截。任务和事件中未额外保存测试用的原始参数和中间结果 |
| 适配器 | 真实 LangChain 客户端以 jsonSchema 和 functionCalling 声明角色与参数，模拟响应完成分解、两次角色生成和汇总 |
| 工作台 | `pnpm --dir workbench build` 和 `pnpm --dir workbench verify` 通过。Chrome 1360×960 下展开配送订单的两个角色及各自查询，390×844 下验证自提单只有库存角色，并检查页面宽度 |

`pnpm demo:multi-agent` 使用虚构订单。S100 可发货、S200 需先补货，均为 6 次模型调用和 2 次只读查询。S300 自提，4 次调用和 1 次查询。四类独立项目通过 `pnpm verify:starter`，含新协作示例、测试和原 HTTP 回环。企微官方 SDK 本机回环及 SQLite、PostgreSQL 单轮请求的费用保护对照检查通过。

示例和工作台用离线模型，协议测试使用本地响应。未测真实模型的分工准确率、线上费用或客户系统。本次验收覆盖单个任务内的顺序协作和待审提案恢复。
