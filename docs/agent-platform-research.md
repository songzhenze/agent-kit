# 开源 Agent 平台选型与接入验证

调研于 2026 年 12 月 23 日。目标是让小团队按客户独立交付，尽量通过配置完成功能，减少以后每次升级都要维护的代码。下文把已运行的组件测试与上游声明的能力分开记录。

各平台在客户项目中的职责和接入顺序见[跨行业工作流架构提案](delivery-architecture.md)。

**试点更新**　[OpenClaw 企微查单与截图验证](openclaw-pilot.md)已跑通本机测试。首选固定查单命令，按需开启自然语言入口，两者共用同一套只读查询和权限检查。自由操作浏览器的方案在本次小模型测试中未通过。

## 先决定客户要买什么

**首个试点选 OpenClaw + 腾讯企微插件，做一个能查订单、截取结果的只读助手。** 这是当前企微、微信、浏览器、桌面需求重合度最高的组合。助手类项目可以直接交付上游产品和客户配置。只有涉及客户独有的规则或可靠写入时，才接入业务服务。

| 客户的核心需求 | 优先用什么 | 我们需要维护什么 |
| --- | --- | --- |
| 私聊查个人订单、截取结果，群内仅查获准公开的信息，后续操作已配对电脑 | [OpenClaw](https://github.com/openclaw/openclaw/tree/v2026.12.18) 和腾讯渠道插件 | 账号映射、带权限校验的查询工具和回图范围。已有合适接口时先试配置，Skill 只说明用法 |
| 国内多渠道、文件处理、企业内多人工作区 | [QwenPaw](https://github.com/agentscope-ai/QwenPaw/tree/v2.3.1)（原 CoPaw） | 渠道配置、成员隔离、客户工具。优先评估自带 Console 和 Hub |
| 员工长期助手、后台任务、远程查看并接管 Agent 的桌面 | [Hermes Agent](https://github.com/NousResearch/hermes-agent/releases/tag/v1.0.8) | 按客户隔离环境，复用现有业务接口。企微入口的维护风险见下文 |
| 客户需要自己拖拽表单、定时任务、表格和多个系统之间的流程 | [Activepieces 社区版](https://github.com/activepieces/activepieces/tree/0.95.0) | 流程模板、字段映射、凭据和错误分支。先用内置 HTTP 节点 |
| 在现有企微里发起草稿，交给指定同事私聊审核并入库 | 继续用[现有企微入口](wecom.md)和 [Agent Kit](../src/runtime.ts) | 换成客户身份、业务规则及下游接口。这个需求单独出现时，新增平台反而多一套部署 |
| 大量 PDF、扫描件、表格问答，要求原文引用 | [RAGFlow](https://github.com/infiniflow/ragflow) | 文档权限、同步和引用准确率测试。先拿客户样本验证解析质量 |

每个客户先选一个主要平台。OpenClaw 和 QwenPaw 做同一类工作，选其一。有明确的跨系统流程再引入流程平台，有检索需求再引入知识库。客户已有可用系统时优先沿用。

## 候选平台的验证范围

### OpenClaw 可以复用渠道和电脑控制

- [主程序 v2026.12.18](https://github.com/openclaw/openclaw/releases/tag/v2026.12.18) 提供 [Skill](https://github.com/openclaw/openclaw/blob/v2026.12.18/docs/tools/skills.md)、[MCP 工具](https://github.com/openclaw/openclaw/blob/v2026.12.18/docs/tools/mcp.md)、[定时任务](https://github.com/openclaw/openclaw/blob/v2026.12.18/docs/automation/cron-jobs.md)和[浏览器控制](https://github.com/openclaw/openclaw/blob/v2026.12.18/docs/tools/browser.md)。[主仓库](https://github.com/openclaw/openclaw/blob/v2026.12.18/LICENSE)及下列两个 npm 发布包标注 MIT。
- [腾讯企业微信团队插件](https://github.com/WecomTeam/wecom-openclaw-plugin/blob/main/README.zh.md)支持智能机器人和自建应用模式、单聊、群聊、模板卡片回调及企微业务工具。[腾讯微信插件](https://github.com/Tencent/openclaw-weixin)支持扫码接入。微信、微信客服、企微内部机器人分别验收，不能互相推断可用范围。
- [电脑控制文档](https://github.com/openclaw/openclaw/blob/v2026.12.18/docs/nodes/computer-use.md)给出了本机或配对设备的截图和动作接口 `screen.snapshot`、`computer.act`。macOS 默认使用 Peekaboo，需要录屏、辅助功能和事件发送权限。Windows 需要相应桌面会话及 CUA 插件，MSIX 的隔离桌面可能看不到员工正在使用的桌面。还需要支持视觉的模型。优先用业务 API，其次用浏览器，只有原生软件才走桌面。

**本机验证**　在 macOS arm64 临时目录使用官方 Node 24.24.0，独立配置插件路径、白名单和启用状态。项目当前环境 Node 24.13.0 低于这个版本的 [OpenClaw 运行要求](https://github.com/openclaw/openclaw/blob/v2026.12.18/package.json)。建议将平台与项目分开部署和升级。

| 实际调用 [CLI 运行时检查](https://github.com/openclaw/openclaw/blob/v2026.12.18/docs/cli/plugins/inspect-and-diagnose.md) | 结果 | 对交付的影响 |
| --- | --- | --- |
| [@wecom/wecom-openclaw-plugin 2026.12.14](https://www.npmjs.com/package/@wecom/wecom-openclaw-plugin/v/2026.12.14) | `loaded`，注册 `wecom`。默认权限下 `before_prompt_build` 被拦截 | 此钩子为模型补充企微工具、媒体和卡片用法。先按最小权限实测回图及卡片，再评估是否需要会话读取权限 |
| [@tencent-weixin/openclaw-weixin 2.4.10](https://www.npmjs.com/package/@tencent-weixin/openclaw-weixin/v/2.4.10) | `loaded`，注册 `openclaw-weixin`。提示调用了已弃用的 SDK 接口 | 锁定已验证的版本组合，升级时回归扫码、收发及重连 |

初次 `plugins inspect <插件 ID> --runtime --json` 的范围均为 `cli`，`gatewayRuntime` 为空。后续试点运行了真实网关和企微插件，操作独立 Chrome 并向本机模拟企微回传了页面截图。个人微信仍只验证了插件加载。真实账号、原生桌面控制、连续感知、实时指引和人工接管等体验仍需单独验证。

### Hermes 适合长期助手和远程桌面协作

2026 年 12 月 23 日复核 [Hermes v1.0.8](https://github.com/NousResearch/hermes-agent/releases/tag/v1.0.8) 的源码、插件目录及文档。下列是上游提供的能力，本次未运行 Hermes 查单或桌面接管测试。[源码采用 MIT](https://github.com/NousResearch/hermes-agent/blob/v1.0.8/LICENSE)，重新分发如使用 Google OAuth 需自备客户端。

- **企微和微信的维护级别不同。** [企微插件清单](https://github.com/NousResearch/hermes-agent/blob/v1.0.8/plugin-catalog/wecom.yaml)标记为社区级别。原内置渠道已移至 [Hermes Labs](https://github.com/NousResearch/hermes-labs-plugins/tree/49f0c0fa124107ab6e672dfe187ddd669f648bd6/wecom)，支持机器人 WebSocket、自建应用回调和图片附件。Nous Research 明示不提供支持，后续可能停更。个人微信的 [iLink 插件](https://github.com/NousResearch/hermes-agent/blob/v1.0.8/plugin-catalog/weixin.yaml)由 Nous Research 官方维护。首个企微项目优先使用已验证的[腾讯 OpenClaw 插件](https://github.com/WecomTeam/wecom-openclaw-plugin)或现有 Kit 入口。
- **桌面协作值得单独试点。** [Computer Use](https://github.com/NousResearch/hermes-agent/blob/v1.0.8/apps/docs/content/en/user-guide/features/computer-use.md)通过 cua-driver 在 macOS、Windows、Linux 操作窗口并截图。[Agent Screen](https://github.com/NousResearch/hermes-agent/blob/v1.0.8/apps/docs/content/en/user-guide/features/bot-screen.md)允许员工查看远程 Linux 桌面、接管登录、交回执行。能看到 Agent 的远程屏幕不代表可以操作员工当前电脑。不同客户仍需隔离主机、文件和凭据。
- **长期工作适合复用。** [记忆](https://github.com/NousResearch/hermes-agent/blob/v1.0.8/apps/docs/content/en/user-guide/features/memory.md)、[技能](https://github.com/NousResearch/hermes-agent/blob/v1.0.8/apps/docs/content/en/user-guide/features/skills.md)和[任务看板](https://github.com/NousResearch/hermes-agent/blob/v1.0.8/apps/docs/content/en/user-guide/features/kanban.md)适合跟进多日任务。还可选用 [Codex App Server](https://github.com/NousResearch/hermes-agent/blob/v1.0.8/apps/docs/content/en/user-guide/features/codex-app-server-runtime.md)。[插件接口](https://github.com/NousResearch/hermes-agent/blob/v1.0.8/apps/docs/content/en/user-guide/features/plugins.md)支持自定义命令和工具。客户查询、权限和审批继续集中在已有服务，避免两套运行时分别实现一遍。

如果下一单需要人工接管，可用测试账号对照“打开远程业务系统 → 员工接管登录 → 交回 Agent → 查单并只截详情”。验收接管期间 Agent 互动暂停、恢复后订单与用户一致、断线和权限撤回后停止操作。首个企微项目暂不同时部署两个 Agent 平台。

### QwenPaw 适合优先使用现成工作台的客户

[v2.3.1](https://github.com/agentscope-ai/QwenPaw/blob/v2.3.1/README.md) 采用 [Apache-2.0](https://github.com/agentscope-ai/QwenPaw/blob/v2.3.1/LICENSE)，提供 Console、多人 Hub、定时任务、技能、MCP、浏览器和工具审批。可以把 Python 服务独立部署，通过已有接口连接 TypeScript 业务系统。桌面应用标注 Beta，[电脑控制代码](https://github.com/agentscope-ai/QwenPaw/blob/v2.3.1/src/qwenpaw/app/computer_use/runtime.py)依赖 macOS 或 Windows 桌面宿主提供原生辅助进程，单独安装 Python 包不足以证明能控制电脑。

**本机验证**　核对 [PyPI 2.3.1 发行包](https://pypi.org/project/qwenpaw/2.3.1/#files) 的 SHA-256 后，检查包内 `qwenpaw/official_channels/`。微信 iLink 和企微插件均为 0.1.2。直接执行企微插件的 `cards/tool_guard.py`，生成按钮卡片，模拟通过、拒绝和损坏的按钮数据，均按预期解析或忽略。未启动完整平台或连接企微。

有两点会影响选型。该版企微插件 `share_session_in_group` 默认为 `true`，订单查询应先关闭共享并验证两位成员互不串单。审批按钮依赖工作进程内的绑定，普通工具确认无法证明满足指定异人审核、重启后继续审批和核对下游回执的要求。

### Activepieces 可以直接调用现有服务

[0.95.0 社区版](https://github.com/activepieces/activepieces/blob/0.95.0/README.md)可配置触发器、HTTP、等待和人工步骤，缺少连接器时支持 TypeScript 扩展。[许可](https://github.com/activepieces/activepieces/blob/0.95.0/LICENSE)对社区部分采用 MIT，企业目录另行授权。[官方 Compose](https://github.com/activepieces/activepieces/blob/0.95.0/docker-compose.yml)包含应用、Worker、PostgreSQL 与 Redis。只需调用一条现成 API 的客户通常不值得为此维护整套服务。

**本机验证**　直接运行 [@activepieces/piece-http 0.13.8](https://www.npmjs.com/package/@activepieces/piece-http/v/0.13.8) 的 `send_request` 动作，向本机随机端口的 [HTTP 服务](../src/http.ts)发起 13 次真实 HTTP 请求。用的是[离线模型](../examples/agents.ts)、临时身份和[内存草稿库](../examples/draft.ts)。未改动生产代码或依赖。未运行平台编辑器、Worker、真实模型和客户系统。

| 验证场景 | 实际结果 |
| --- | --- |
| 重复提交同一个 `requestKey`，再以审核人读取 | 同一任务，`200 waiting`，写入 0 次 |
| 发起人自行审批，审核人提交旧版本 | 分别返回 403 和 409，写入 0 次 |
| 按正确版本批准，然后重放批准 | 首次 `200 succeeded`，重放 409，该任务只写入 1 次 |
| 新建另一任务并拒绝 | `200 rejected`，没有新增写入 |
| 在第三个任务中模拟已落库但丢失回执 | `200 uncertain`，再次批准返回 409，同键重发仍是原任务，写动作只调用 1 次 |

配置流程时必须读任务状态。测试用的 `failureMode=continue_all` 下，成功响应读取 `body.task.status`，403 和 409 要从 `response.status` 与 `response.body.error` 读取。节点在错误时还会输出请求体，生产环境要检查执行历史和日志脱敏。只有 `succeeded` 可报告写入成功，`uncertain` 转[人工核账](operations.md)，禁止更换事件号重做。

## 按功能决定还要写多少代码

| 开发顺序 | 具体做法 | 什么时候才需要写代码 |
| --- | --- | --- |
| 1. 直接配置 | 上游负责会话、模型切换、定时、工具选择、浏览器和设备配对。交付配置样例、版本清单和验收用例 | 现成工具缺少业务数据权限时，不能仅靠提示词补救 |
| 2. 连接现有能力 | 优先用客户已有的受控 API、平台原生节点或已审查的 MCP 服务。Skill 说明如何完成任务 | 平台无法传递可信身份或过滤敏感字段时，补一个窄接口，例如仅允许按订单号查询本人可见数据 |
| 3. 保护写操作 | 由客户原审批系统或 Kit 中的一处统一管理授权、版本和回执。保留[审批前版本检查和写入幂等](../src/runtime.ts) | 只实现客户特有的身份映射、校验规则、写入连接器和回执查询。等多个项目重复使用后再抽成插件 |

**举例**　客户在企微私聊问“查一下这票海运现在到哪了”。先从可信账号确定可见范围，调用只读订单接口。客户系统仅有网页时用受限浏览器打开详情，按需截取结果区域，脱敏后发回本人私聊。普通查询到此结束。若用户要求改订舱信息，再进入独立审核流程。货代字段和规则留在客户工程。

接入时有四项约束。

- 同一个机器人只设一个收消息入口。试点使用独立测试机器人。Kit 的[现有企微路由](../src/channels/router.ts)负责投递私聊审批卡片，单独调用 HTTP 创建任务不会自动触发这条路由。外部平台发起的任务需要接入已有审核界面或补一条可信的审核通知通道。
- 发起方可通过 `POST /tasks` 提交 `agent`、`input` 和稳定的 `requestKey`，再用 `GET /tasks/{id}` 取状态。审核端核对展示过的版本，以独立身份调用 `POST /tasks/{id}/decision`。禁用模型自行指定角色、审批或持有审核密钥。[两个静态令牌](../src/service.ts)仅供演示。
- 业务流程只保留一个状态来源。Kit 当前的草稿任务会自行调用模型。让上游传原始需求，避免两边分别生成草稿。已有系统能独立完成受控写入时，直接使用它即可。
- 按[OpenClaw 信任模型](https://github.com/openclaw/openclaw/blob/v2026.12.18/docs/gateway/security/trust-model.md)为互不信任的客户隔离网关、账号、设备、数据和密钥。群成员不能借助手访问员工个人桌面。仅开放本次需要的应用、域名和工具，核查截图的发送对象、模型传输和日志留存。

## 其他平台在什么条件下值得选

下列项目按公开源码、部署清单和许可筛选，未在本机部署。许可判断用于技术选型，向客户分发前还要核对实际版本、插件、商标、第三方服务和模型条款。

| 项目 | 适合直接使用的部分 | 影响选型的条件 |
| --- | --- | --- |
| [Coze Studio](https://github.com/coze-dev/coze-studio/tree/v0.5.1) | 客户明确需要一整套中文 Agent 搭建、发布、知识库与工作流平台时优先评估 | [Apache-2.0](https://github.com/coze-dev/coze-studio/blob/v0.5.1/LICENSE-APACHE)。[Compose](https://github.com/coze-dev/coze-studio/blob/v0.5.1/docker/docker-compose.yml)含 MySQL、Redis、ES、Milvus、MinIO 和消息队列等，先确认有人维护 |
| [Langflow](https://github.com/langflow-ai/langflow/tree/v1.14.1) | 可视化模型链路，导出 JSON，发布 API 或 MCP 工具 | [MIT](https://github.com/langflow-ai/langflow/blob/v1.14.1/LICENSE)。适合搭建 AI 流程，企微和桌面交付还要单独验证 |
| [RAGFlow](https://github.com/infiniflow/ragflow#readme) | 文档解析、检索、引用追溯 | [Apache-2.0](https://github.com/infiniflow/ragflow/blob/main/LICENSE)。上游建议起步 4 核、16 GB 内存、50 GB 可用磁盘，按文档量评估 |
| [Dify](https://github.com/langgenius/dify) | 单客户自托管的知识库与工作流，特别是客户已在使用时 | [附加许可](https://github.com/langgenius/dify/blob/main/LICENSE)将工作区视为租户。多租户运营及使用其前端时移除或修改标识涉及额外授权。只调用后端不受前端标识条款约束 |
| [n8n](https://github.com/n8n-io/n8n) | 给已合法部署的客户配置内部自动化 | [Sustainable Use License](https://github.com/n8n-io/n8n/blob/master/LICENSE.md)限制使用和分发。提供配置服务、收费转售软件、嵌入自有产品需要分开判断 |
| [DeerFlow](https://github.com/bytedance/deer-flow) | 沙箱研究和长任务 | [MIT](https://github.com/bytedance/deer-flow/blob/main/LICENSE)。首单更看重企微到指定电脑的链路，暂不增加另一套助手运行时 |
| [Flowise](https://github.com/FlowiseAI/Flowise) 与 [Mastra](https://github.com/mastra-ai/mastra) | 前者支持可视化搭建，后者适合 TypeScript 定制开发 | 调研时 [Flowise 仓库](https://api.github.com/repos/FlowiseAI/Flowise)显示已归档。Mastra 仍需开发者构建应用，[企业目录单独授权](https://github.com/mastra-ai/mastra/blob/main/LICENSE.md)，目前没有足够理由替换已用的 LangGraph |

## 首个试点的验收与退出条件

1. **先跑只读闭环。** 用独立企微测试机器人、两个不同权限的测试成员和一套样例订单。验证私聊、群内提问、两人交错追问、无权订单、断线重连、结果截图和脱敏回传。未获授权的信息不得出现在群聊、另一用户的上下文或执行日志。
2. **再测客户真正使用的设备。** 分开记录浏览器、macOS、Windows 的成功率和耗时。验证目标窗口选择、撤销权限、锁屏、人工停止和设备断线。任一越权或误操作都暂停桌面交付，保留只读 API 或浏览器方案。
3. **有写需求再验审批。** 在测试业务系统验证指定人私聊、旧版本、重复投递、审批前后重启、下游写入后丢回执。要求越权与拒绝零写入，同一操作最多生效一次，回执不明时可查证且不会自动重写。
4. **按交付成本决策。** 记录从空环境到交付的实际工时、改动的上游文件、定制接口数、运行服务数、升级回滚时间和每单模型成本。优先通过配置和公开接口完成。若必须长期维护上游分叉、开放通用终端权限或无法隔离用户，停止这条路线。工作台需求改测 QwenPaw，固定流程回到现有 Kit。

通过试点后再固化可复用的版本清单、脱敏配置、业务接口和回归用例。暂缓自研聊天工作台、通用 Agent 调度、可视化编排器、设备配对、截图引擎和多租户管理后台。
