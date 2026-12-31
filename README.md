# 初构 Agent Kit

为独立的客户项目提供 TypeScript 运行时、HTTP 入口、可选的企业微信机器人和项目生成器。支持结构化提取、多轮只读查询、多 Agent 协作、长期偏好、会话摘要和带原文引用的知识库问答。写操作由有权限的人确认后执行。离线演示无需模型或企微账号。

我们的愿景是用 AI 改造各行各业的工作流。先沿用客户现有流程，帮一线员工在具体环节提效。积累足够的行业经验、验证工具成熟度后，再和客户评估是否值得重构。新项目可从[现有工作流提效与验收模板](docs/workflow-brief.md)和[架构提案](docs/delivery-architecture.md)开始。

## 快速进入一个行业

使用 Node.js 24.13 及以上的 24 系列和 pnpm 10.30.3。先在本机体验三个只读助手，所有材料均为虚构样例。

```sh
pnpm install --frozen-lockfile
pnpm new --list
pnpm assist freight
pnpm assist manufacturing
pnpm assist retail
printf '提单号：DEMO-1024\nETA: 2027-01-16\n预计到港：2027-01-18\n' | pnpm assist freight --stdin
```

最后一条命令会列出两个不同的预计到港日期及原文行号。离线模式只识别每行一个「字段名或别名：值」。处理自然语言需要接入获准的模型。结果由员工核对，助手不会选定某个冲突值或修改订单。

```sh
pnpm new ../customer-a --template freight
cd ../customer-a
pnpm install --frozen-lockfile
pnpm test
pnpm eval
pnpm demo:wecom
```

新行业可以复制一份[行业配置](profiles/manufacturing.json)，调整字段、别名和脱敏示例，再从底座目录运行 `pnpm new ../customer-b --profile ./profile.json`。每个项目只带一份行业配置。详见[五层架构与接入指南](docs/industry-starter.md)。[早期企微查单与截图试点](docs/openclaw-pilot.md)是独立实验。

## 通用运行时与审批示例

以下命令在本仓库根目录执行。不带行业选项的生成命令保留通用摘要与审批示例。

```sh
pnpm install --frozen-lockfile
pnpm demo
pnpm test
```

演示提取“周会”的两条待办，再根据测试资料生成一份草稿。审批前草稿库为零条，重开数据库后模拟批准一次，重复批准被拦截，最终只有一条。运行结束会清理演示用临时目录。

```sh
pnpm new ../my-agent
cd ../my-agent
pnpm install --frozen-lockfile
pnpm test
pnpm demo
```

这会生成独立的源码、依赖锁、测试、HTTP 服务、企微示例和 Dockerfile。父目录须存在，目标目录须不存在。目录名以小写字母开头，可含小写字母、数字、短横线。脚手架使用文件白名单，不复制已有的 .env、数据和依赖目录。生成项目的 `examples/agent.ts` 是新增业务逻辑的起点。生成的是源码快照，底座后续更新需要显式合并和验证。

## 接入企业微信

执行 `pnpm demo:wecom` 离线体验文本处理、追问、审批和重复消息去重。生成的独立项目也有同一命令。运行 `pnpm verify:wecom` 可在本仓库用官方 SDK 连接本机模拟服务。

要接收真实消息，按[企微接入与验收](docs/wecom.md)配置内部智能机器人，再运行 `pnpm build && pnpm wecom`。默认只允许名单内成员单聊。指定群 ID 后可在群内使用，指定独立审核人后开启 `/draft`。普通任务回复原会话，草稿全文和按钮只发审核人私聊。原 HTTP 服务独立运行。可选群 Webhook 只推送状态。

[渠道路由](src/channels/router.ts)复用运行时授权、去重与审批，处理异步消息、持久会话和失败补发。用 [Route](src/channels/types.ts) 定义业务追问和任务选择，用 [企微适配器](src/channels/wecom.ts) 解析和发送消息。当前支持文本、补充输入、会话重置和按钮事件，个人微信和微信客服尚未接入。

## 如何定义一个任务

用 `defineAgent` 定义边界，`createRuntime` 提供任务管理。下例可在本工程 `examples/` 下作为独立的 TypeScript 模块运行。

```ts
import { z } from 'zod';
import { createRuntime, defineAgent, fakeModel } from '../src/index.js';

const summary = defineAgent({
  id: 'summary', version: '1',
  input: z.strictObject({ text: z.string().trim().min(1).max(1000) }),
  output: z.strictObject({ summary: z.string().min(1).max(120) }),
  system: '从输入提取一句摘要，只用原文信息。',
  authorize: (actor) => actor.roles.includes('run'),
});
const app = createRuntime({
  project: 'notes',
  model: fakeModel(() => ({ summary: '下周开会' })),
});
try {
  app.register(summary);
  const task = await app.start('summary', { text: '下周开会' }, {
    actor: { id: 'user-01', roles: ['run'] },
    requestKey: 'event-01',
  });
  console.log(task.status, task.result);
} finally {
  await app.close();
}
```

默认只生成一次。可以用 `reader` 加载固定资料，按需开启规划、协作、记忆和 RAG。带审批的流程使用 LangGraph.js 的 StateGraph、interrupt 和 Command。

| 要做的事 | 从哪里改 |
| --- | --- |
| 定义输入输出、提示、业务版本和谁能发起 | [示例任务](examples/agents.ts) 中的 `extract` 和 `draftExample` |
| 对接只读资料 | `reader.read` 接收校验后的输入和服务端上下文，返回值须通过 `reader.output`。模型看到的是 `{ input, source }` |
| 校验事实和计算规则 | `validate(output, input, source, observations, evidence, contributions)` 必须返回 true 才能继续。后三个参数依次为本次规划的完整查询记录、核对后的引文、已校验的角色贡献。金额和业务规则应由应用代码核实 |
| 审批后写入系统 | `action.authorize` 检查审核权限，`current` 只读核对当前版本，`execute` 使用 `idempotencyKey` 并返回确认回执。参考 [草稿示例](examples/draft.ts) |
| 接入模型 | 使用 [LangChain.js 适配器](src/model.ts) 或实现 [Model](src/types.ts)。详见 [运维说明](docs/operations.md) |
| 持久化和观测 | `storage` 传入 SQLite 或 PostgreSQL，`onEvent` 默认仅收到状态、错误码、用量和耗时等元数据 |
| 接入已有应用 | 通过 [SDK 入口](src/index.ts) 或 [HTTP 适配器](src/http.ts) 注入可信身份，密钥只留在服务端 |

示例注册了两个 Agent，共享同一套底座。客户字段、行业规则、第三方接口和访问策略保留在各自的应用里。通用模板不预置行业逻辑。

## 可选桌面操作

用 `pnpm demo:desktop` 离线演示“从订单读取预计到港日期 → 确认订单与变更 → 填入另一应用的草稿 → 回读”。该命令使用模拟窗口和离线模型，不接触真实桌面。查看[示例](examples/desktop.ts)、[业务接口](src/desktop.ts)与 [Agent Desktop 适配器](src/agent-desktop.ts)。

在已解锁的 macOS 上，可用 `pnpm verify:desktop` 测试真实 CLI 和两个临时原生应用。需要 Swift 编译器、辅助功能权限及 [Agent Desktop v1.4.1](https://github.com/vercel-labs/agent-desktop/releases/tag/v1.4.1) 原生发行包。可用 `AGENT_DESKTOP_BIN` 指定可执行文件绝对路径，默认使用 `output/agent-desktop-1.4.1/agent-desktop`。验收仅对自建测试进程的虚构订单模拟批准，按 Ctrl+C 可停止。

现有服务默认不开启桌面访问。读字段可接入 ReAct，填草稿必须通过审批，首版不开放任意点击、键盘指令、自动提交或截图。接入与限制见[运维说明](docs/operations.md#可选桌面操作)。

## Multi-Agent 协作

执行 `pnpm demo:multi-agent` 运行[发货评估示例](examples/dispatch.ts)。在工作台可选择「新建任务 → 协作发货评估」，展开任务分解、库存核对、物流核对、结果汇总，查看每次工具调用和校验。

| 虚构订单 | 协调者分工 | 离线结果 | 模型调用 / 只读查询 |
| --- | --- | --- | --- |
| S100 配送 8 件 | 库存、物流 | 库存 12 件，今日可揽收，可发货 | 6 / 2 |
| S200 配送 6 件 | 库存、物流 | 库存 3 件，今日无法揽收，先补货 | 6 / 2 |
| S300 自提 5 件 | 仅库存 | 库存 12 件，可自提 | 4 / 1 |

用 `defineRole` 配置每个角色的系统提示、输入输出、权限和可选的只读工具。用 `defineAgent` 的 `collaboration: { roles: [inventory, shipping], maxTasks: 2, validatePlan }` 启用协作。模型提出分工，运行时先检查整份计划，再按顺序执行角色。协调者将已校验的贡献汇总为一个结构化结果，业务代码复核结论。任何角色失败都会停止，写操作仍需统一审批。

各阶段共享一个任务的时间、步数、token 和费用预算。配送示例设置 `limits.maxSteps = 8`，启用审批与写入还需另留 2 步。分工与子任务结果仅用于当前运行，Trace 保存角色名、步骤和耗时等元数据。详见[协作协议与边界](docs/operations.md#多-agent-协作)及[专项测试](tests/collaboration.test.ts)。

## 自主规划与长期记忆

运行 `pnpm demo:react`。这个[离线示例](examples/react.ts)先保存成员偏好的会议室，再重开 SQLite。助手查到首选的松厅已占用，改查竹厅，确认空闲后给出建议。共调用模型 3 次、工具 2 次。新会话保留偏好，上一轮的建议只在原会话可见。演示结束会清除临时数据。

两项能力可以独立开启。已有行业助手继续只处理本次材料。

| 配置 | 用途 |
| --- | --- |
| `planning: { tools: [check], maxRounds: 3 }` | 用 `defineTool` 声明只读工具、参数、返回值和授权。每轮模型更新计划并选择一次查询或给出结论。运行时校验并回传观测，重复查询和超限会停止 |
| `memory: { keys: ['preferredRoom'], summarize: (_, result) => result.recommendation }` | 可信服务端通过 `remember` 更新允许的偏好。传入 `sessionId` 后自动召回同会话的成功任务摘要。应用决定哪些信息可留存 |
| `action` | 只有通过最终校验的结果可以进入人工审批。模型不能直接执行写操作。重启后审批沿用原提案 |

详细的模型返回格式、预算、隔离、清除和备份方式见[运维手册](docs/operations.md#自主规划与记忆)。使用 `sqliteStore` 或 `postgresStore` 才能在重启后保留记忆。

## RAG 知识库问答

运行[员工手册示例](examples/rag.ts)，体验文档写入、重开 SQLite、按权限检索、回答和核对出处。

```sh
pnpm demo:rag
pnpm demo:rag "会议室预订要提前多久？"
pnpm demo:rag "停车场在哪？"
```

员工能查到差旅报销期限和会议室预订规则。管理层资料不会交给普通员工的模型。停车场问题未命中，返回 `NO_EVIDENCE` 并跳过生成。离线示例用原文摘录验证流程。

在 `defineAgent` 中设置 `rag.query`、`authorizeRead`、`authorizeWrite` 即可启用。默认本地 BM25 检索，可选 `createEmbeddingModel` 进行向量与关键词混合检索。通过 `app.knowledge.upsert`、`search`、`remove` 管理资料。回答的 `task.citations` 含文档、版本和位置，`app.knowledge.evidence(task.id, actor)` 可取回对应原文。详见[接入与权限说明](docs/operations.md#rag-知识库)。

[示例](examples/rag.ts)启用了本地独立重排。也可用 `createReranker` 适配外部服务。启用 `memory.autoSummary` 和 `memory.retrieval` 后支持本机抽取摘要、按相关性召回偏好和旧摘要、可选向量去重。查看 [记忆配置和执行链路](docs/operations.md#自动摘要与相关记忆)。

## React 工作台与模型评测

```sh
pnpm --dir workbench install --frozen-lockfile
pnpm studio
```

打开 [本地工作台](http://127.0.0.1:4410)。首次启动会在 `data/studio` 创建示例知识库并运行 6 个离线任务。可新建问答、查询示例物流、按状态筛选任务、查看 `task.trace`、管理文档和记忆、对比本机模型实测结果。工作台仅供本机单用户演示，独立于业务数据库，不要接入客户资料或对外转发端口。运行时与生成项目不依赖 React。

`pnpm benchmark` 跑离线基线。配置真实模型后使用 `pnpm benchmark --live`，逐组查看提取、工具选择、带引文问答、准确率、P50/P95、token 和估算费用。详见[复测步骤与本机报告](docs/benchmark.md)。

## 防刷与费用控制

默认每个运行时每分钟 60 次、并发 4 个操作。企微等独立成员入口还按每人每分钟 20 次、并发 3 个任务限制。共享令牌的 HTTP 示例、单账号 MCP、工作台和批量评测跳过个人限制。正常问答不增加模型调用、提示词或用户操作。

接入付费模型时可在 [环境变量示例](.env.example) 配置单任务 token、单任务费用和项目日预算。预算默认关闭。启用日预算后，默认达到 80% 记录预警，达到上限后暂停新的模型调用，次日恢复。并发和已发出的请求仍可能计费，硬额度请在模型供应商侧设置。详见[配置与日志说明](docs/operations.md#请求频率与消费保护)。

## 试用 HTTP 服务

本机启动时可在同一终端临时生成两枚不同的令牌。示例默认绑定本地回环。运行前确认当前终端没有设置外部的 DATABASE_URL 和生产配置。

```sh
export RUN_TOKEN="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
export REVIEW_TOKEN="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
pnpm build
MODEL_MODE=offline node dist/examples/server.js &
agent_pid=$!
```

看到 `Agent HTTP listening 127.0.0.1 4380` 后，在同一终端创建草稿并读取待审对象。重复请求沿用相同的 `requestKey`。

```sh
base=http://127.0.0.1:4380
curl -sS "$base/tasks" -H "Authorization: Bearer $RUN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"agent":"draft","requestKey":"draft-001","input":{"text":"下周讨论项目安排"}}'
```

查看返回的 `task.id`、`task.result`、`task.revision` 和 `task.expiresAt`。将任务编号和版本填入下一段命令。以下批准只用于示例草稿库，若要拒绝则将 approve 改为 false。

```sh
task_id='替换为返回的任务编号'
revision=1
curl -sS "$base/tasks/$task_id" -H "Authorization: Bearer $REVIEW_TOKEN"
curl -sS "$base/tasks/$task_id/decision" -H "Authorization: Bearer $REVIEW_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"approve\":true,\"revision\":$revision}"
kill "$agent_pid"
unset RUN_TOKEN REVIEW_TOKEN
```

常规启动可根据 [.env.example](.env.example) 创建本地 .env，再用 `pnpm build && pnpm start`。两个令牌对应固定示例身份。生产接入需要替换身份验证。HTTP 服务与静态站点可独立部署。

| 路径 | 请求与权限 |
| --- | --- |
| `POST /tasks` | 发起人提交 agent、requestKey、input，可选 sessionId。一个项目内 requestKey 唯一，重试可取回原任务。身份、内容或启用记忆时的会话不一致返回 409 |
| `GET /tasks/<id>` | 当前仍有权限的发起人或对应审核人查看任务。等待超时会在访问时标为 expired |
| `POST /tasks/<id>/decision` | 审核人提交 approve 布尔值和所见 revision。只执行已保存快照，禁止在审批请求中替换参数 |
| `POST /tasks/<id>/cancel` | 有查看权限者可取消 running 或 waiting 任务。可传空请求或空 JSON 对象 |

请求使用 Bearer 令牌，JSON 请求体上限 64 KiB。返回 200 表示获得任务记录，**还需检查 task.status**。`waiting` 须人工决定，`succeeded` 表示成功，`uncertain` 需先查下游回执。请求错误会返回 `{ "error": "错误码" }`。服务按请求同步执行到等待点或终态，客户端断开不代表写入已撤销。

## 验收与交付

| 命令 | 覆盖 |
| --- | --- |
| `pnpm typecheck` | TypeScript 严格检查 |
| `pnpm test` | 离线模型、模拟协议响应、审批、预算、HTTP、并发、SQLite 跨进程重启与写后崩溃。未设置 TEST_DATABASE_URL 时跳过 PostgreSQL 相关测试 |
| `pnpm build && node scripts/verify-protection.mjs` | 使用本地模拟响应，逐对核对防护开关前后的模型请求体、用量和额外耗时 P95。默认用临时 SQLite，可通过 TEST_DATABASE_URL 增测专用 PostgreSQL |
| `TEST_DATABASE_URL="$TEST_DB" pnpm test` | TEST_DB 指向临时专用 PostgreSQL 数据库，增加真实连接池竞争、重启和故障恢复验证。测试会建表，不可使用业务库 |
| `pnpm verify:starter` | 生成通用、货代、制造、零售四个独立工程，离线安装、测试、演示和 HTTP 回环，行业工程再做样本回放、MCP 发现与工具调用。需要依赖缓存和本机回环权限 |
| `pnpm demo:wecom` | 不联网的企微文本、追问、私聊审核和去重演示 |
| `pnpm verify:wecom` | 使用官方 SDK 与本机 WebSocket 模拟服务互发消息，需要回环权限和可选依赖 |
| `pnpm demo` | 两个通用示例，实际写入一次临时 SQLite 数据库 |
| `pnpm demo:react` | 按偏好查询、根据工具结果调整计划、跨会话召回与清除 |
| `pnpm demo:multi-agent` | 订单拆分、按需分派角色、独立查询、汇总及业务复核 |
| `pnpm demo:rag` | 员工手册问答、权限筛选和出处核对 |

详细结果见[验收记录](docs/verification.md)。交付前检查 [部署、故障恢复与升级](docs/operations.md) 和 [选型与架构](docs/architecture.md)。内置模型协议测试使用真实 LangChain 客户端和模拟网络响应。供应商兼容、生产网络、权限体系与容器运行环境仍需按目标项目验收。
