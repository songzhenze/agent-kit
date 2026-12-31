# 运行、恢复和交付

## 运行选择

- **本地演示**使用 `pnpm demo`。离线模型提供预设答案或简单字符串处理，只验证调用路径和控制逻辑。不要据此判断真实模型质量。
- **本地服务**使用 `pnpm install --frozen-lockfile`、`pnpm build`、`pnpm start`。Node.js 24.13+ 的 24 系列，pnpm 10.30.3。Node 24.13 会提示 node:sqlite 仍为实验功能。LangGraph 的 SQLite 检查点依赖 better-sqlite3，在缺少预编译包时需要 Python、make、C++ 编译环境和匹配的 Node 头文件。正式安装要允许锁文件中的该原生模块构建。
- **生产服务**建议一客户一套服务、数据库和密钥。每个项目使用固定 project，升级时保留该标识。配置 NODE_ENV=production 和独立 DATABASE_URL，启用数据库连接加密和证书校验，先用单个实例完成首次建表及检查点迁移，再扩容。任务表和 LangGraph 检查点各用一个 PostgreSQL 连接池，按数据库连接上限控制副本数。预置的示例身份只适用于开发联调。
- **SDK**默认使用内存存储，服务重启会丢失任务与去重记录。要恢复任务需传入 `sqliteStore(directory)` 或 `await postgresStore(url)`。完成工作后调用 `await runtime.close()` 释放存储。SDK 不会自动读取 .env，命令行服务的环境配置由 `src/service.ts` 处理。

### 服务与模型配置

| 配置 | 说明 |
| --- | --- |
| HOST / PORT | 默认 127.0.0.1 / 4380。外部访问建议通过可信反向代理或后端，开启 HTTPS、限流、请求大小限制和访问日志脱敏 |
| RUN_TOKEN / REVIEW_TOKEN | 示例使用两枚不同的 32–128 位随机字符串，仅字母、数字、短横线和下划线。每个身份须独立保管，禁止传给前端 |
| DATA_DIR / DATABASE_URL | 开发默认 ./data。设定数据库连接串后任务和检查点存入 PostgreSQL。主工程示例的模拟草稿库仍保存在 DATA_DIR/example-drafts.sqlite，仅供单机演示 |
| MODEL_MODE | 默认 offline。只有显式选择 live 才会使用下面的在线配置 |
| MODEL_BASE_URL / MODEL_NAME / MODEL_API_KEY | Chat Completions 的 API 根地址、模型名和服务端密钥。只允许 HTTPS 或本机 HTTP，禁止重定向。使用前确认数据处理地点和保留政策 |
| MODEL_METHOD | 默认 jsonSchema，另支持 functionCalling，后者用于声明结构化返回格式。模型不能直接调用外部写工具 |

底座使用 LangChain.js 的 @langchain/core 和 @langchain/openai 适配器。不同厂商需用脱敏输入独立验证结构化输出、请求参数、拒答、截断、用量上报、429、超时及取消。客户端会发送 `store: false`，仍需核实平台的数据政策。适配器禁用 SDK 重试，外部模型异常不会切到其他服务商。若不兼容，请在项目层实现 Model 并保留输出校验和取消信号。

生产应用需要用 `createAgentServer(runtime, authenticate)` 注入可信的服务端身份或从已鉴权的后端调用 SDK。鉴权回调同步返回含 id 和 roles 的身份。角色、任务版本和工具清单由服务端确定。项目层负责细粒度数据范围、发起与审核分离以及即时撤权。涉及高风险写操作时，在 `action.current` 和下游事务中再次校验实时权限、有效期及对象版本。

### 可选企微进程

机器人通过 `pnpm wecom` 单独运行，配置与验收见项目内的企微接入文档（独立项目为 WECOM.md）。每个 Bot ID 仅启动一个实例。不要与多个 HTTP 副本一起自动扩容。生产环境还需为渠道的 PostgreSQL 连接池预留容量。群通知发送失败、认证重试耗尽和消息重试停止均应告警。消息重试只恢复接入处理或补发，不能处理业务回执不明。

### 部署模板

```sh
docker build -t agent-service:local .
docker run --rm --env-file /secure/path/runtime.env \
  -p 127.0.0.1:4380:4380 agent-service:local
```

容器默认生产模式，以 node 用户运行。上面的环境文件需提供 DATABASE_URL 和两枚独立令牌，保留容器内 HOST=0.0.0.0，端口只映射至宿主机回环。请根据实际环境替换路径。示例数据不应用于线上，客户项目应替换模拟工具，并将持久化数据置于外部服务或受控持久卷。发布前在目标架构构建镜像，实际验证依赖、连接、权限和优雅退出。当前交付未做容器实测。

## 可选桌面操作

`pnpm demo:desktop` 仅使用离线模型和内存数据。真实桌面需要在员工本机显式创建驱动。默认 HTTP、企微、MCP 和工作台不注册桌面工具。生成项目复制 TypeScript 适配器、离线示例和测试，原生程序及本仓库的 macOS 验收脚本不随项目分发。

### 部署与接入

1. 从 [Vercel Labs 官方发行页](https://github.com/vercel-labs/agent-desktop/releases/tag/v1.4.1) 选择平台匹配的原生包，对照发行摘要校验。macOS 保留同目录下的 helper。只使用可信路径，运行 `agent-desktop version` 确认发行版本 1.4.1、JSON 版本 2.7。通过 `agent-desktop permissions` 查看状态，本模块不主动申请授权。升级时重新验收再替换二进制，并重启工作进程。
2. 用测试账号在指定应用确认窗口标题、记录编号字段和业务字段的唯一 `native_id.value`。只处理可读取字符串值的 `textfield` 和 `statictext`，写入限定支持 `SetValue` 的文本框。检查页面是否自动保存或触发通知，存在副作用时不要配置成草稿。禁止选择密码或支付字段。不支持稳定标识的应用需要单独评估。
3. 从可信配置传入原生二进制绝对路径。用 `createAgentDesktop` 创建驱动，注入 `createDesktopTool` 或 `createDesktopTransfer`。可用其他实现替换 `DesktopDriver`，替换时同样要复核目标、处理取消、验证写后结果。不要把驱动本身暴露给模型。
4. 绑定专用本机用户与可信进程，尽量指定实际 `pid`。应用名和窗口标题仅用于定位，不证明账号、业务权限或软件身份。每个桌面使用一个执行进程，建议设置 `limits.concurrency = 1` 和短审批期限。进程内只允许一个填入动作同时执行，多进程之间没有共享业务锁。

### 只读查询

将下例的工具放入现有 Agent 的 `planning.tools`。真实业务把示例中的用户与订单判断换成当前账号的记录权限检查。Agent 的 `validate` 应核对返回值来自本次请求对应记录的工具结果。

```ts
import { createAgentDesktop, createDesktopTool } from '../src/index.js';

const driver = createAgentDesktop(process.env.AGENT_DESKTOP_BIN!);
const lookup = createDesktopTool({
  name: 'arrival', description: '核对订单中的 ETA 或 ATA',
  driver, source: { app: 'KitOrder', title: 'Order', record: 'Order', fields: ['ETA', 'ATA'] },
  authorize: (actor, query) => actor.roles.includes('read-orders') && query.record === 'DEMO-1024',
});
```

模型可选择获准的 `record` 和 `field`。程序核对当前窗口上的记录编号，只返回所选字段值。读取不触发点击、滚动或键入。

### 审批后跨应用填入

参考 `examples/desktop.ts` 的 `orderTransfer`。将真实驱动传给工厂，将返回的定义注册到带获准模型的本机运行时。通过 `start` 提交 `{ record, goal }` 与可信身份、唯一请求编号。示例只允许 DEMO-1024 和“填写预计到港日期”或“填写实际到港日期”。`authorizeRecord` 在读取前核验记录，`validate` 将目标语义、来源字段与日期格式绑定。更换字段及业务约束时递增 Agent 版本。

固定流程每次提案调用一次模型。模型只能从允许的来源字段选择原值，审批人核对来源、订单、目标、旧值和新值后，用任务的 `revision` 调用 `decide`。提案中的 `result.revision` 只用于绑定界面状态。示例的自动批准仅供虚构数据验收。重新打开窗口、记录不符、来源或旧值发生变化时，不得沿用旧提案。系统使用新快照中的控件引用，通过标准输入传值，要求 CLI 验证且再次回读目标订单与字段。`verified: element_value` 只证明控件当时显示该值，`applicationCommit: not_verified` 表示后台保存未经验证。

- **停止与恢复**　向 `start` 和 `decide` 传入本机停止按钮关联的 `AbortSignal`。运行时 `cancel` 仅适用于运行中或待审任务。执行阶段中断、回执缺失或核验失败时按 `uncertain` 人工核对，禁止自动重放。界面操作无法原子完成旧值比较与写入，停止无法撤销已送达事件。
- **数据与开销**　CLI 在本机读取指定窗口的紧凑控件树，使用临时状态目录，正常退出或报错后清理。进程异常终止可能留下临时文件。模型不接收整棵树或截图，填入任务会发送目标、原值、候选字段、订单和版本。提案和回执受现有账本及检查点的留存策略约束。外部模型需事先获准。一次运行时读取可包含多个本机命令，模型调用次数不能换算成 token 降幅。
- **异常处理**　启动失败、版本不符、桌面锁定、权限不足、窗口不唯一、快照不完整、字段不可读或重复都应停止。检查桌面状态及本机配置，禁止通过全屏截图或坐标点击回退。单个命令最多 6 秒，标准输出上限 1 MiB，字段值最多 512 字符。只接受明确返回的字符串值。

## 多 Agent 协作

在 `examples/dispatch.ts` 查看完整配置，执行 `pnpm demo:multi-agent` 离线复现。对普通 Agent 增加 `collaboration` 后，该 Agent 负责分解和汇总。仅需向运行时注册协调者。角色配置随协调者一起发布，修改角色、工具、数据范围或提示词时递增协调者版本。

1. **拆分任务**　协调者的模型收到 `{ input, maxTasks }`。角色名、职责和各自参数结构在响应 schema 中声明。模型可以按输入选择角色，例如返回 `{"tasks":[{"role":"inventory","input":{"sku":"box"}},{"role":"shipping","input":{"route":"east"}}]}`。只接受白名单角色。角色总数 1–16，`maxTasks` 默认 4，允许 1–8，运行时还会按剩余步数下调。空计划、重复的角色与参数组合、非法参数均会失败。相同角色可以处理不同参数。
2. **检查整份计划**　用 `defineRole` 声明 `name`、`description`、`system`、Zod `input` 与 `output`、`authorize(actor, input)`，可加 `planning` 和 `validate(output, input, observations)`。建议使用 `z.strictObject` 拒绝额外字段。运行时先校验所有分工和角色权限。业务方可用 `collaboration.validatePlan(tasks, input)` 强制要求特定角色参与、限制可查询的记录，拒绝漏项、换单和多余查询。例子中自提只核对库存，配送必须同时核对商品和线路。
3. **按计划顺序执行**　每项使用单独的系统提示、输入、观测和输出结构。未启用规划时模型直接收到自己的参数。启用后按下方 ReAct 协议使用该角色的只读工具。每次模型调用、工具尝试和结果校验都会复查角色权限。工具还须按调用者和实际参数自行鉴权。角色没有独立的外部调用入口，不继承父任务的记忆、资料、工具或其他角色结果，不能注册写动作或递归分派。
4. **汇总与复核**　所有角色通过校验后，协调者收到原始 `input` 和按分工顺序排列的 `contributions: [{ role, input, output }]`。可同时启用固定资料、记忆、RAG 和协调者自己的 ReAct。用第六个参数 `validate(output, input, source, observations, evidence, contributions)` 对照角色结果重算关键结论。任一环节失败即停止，只有最终结果可参与摘要、进入审批和写入。已生成的提案和历史任务按父任务权限访问，涉及敏感结果时应同时限制父任务的发起、查看、审批与写入权限。

所有阶段复用一个任务、发起人、模型适配器、截止时间和预算。每次生成、工具读取或重试分别计一步。两个单次生成的角色共需 4 步，两个各查一次工具的角色共需 8 步，需在 `createRuntime` 设置 `limits: { maxSteps: 8 }` 或更高。审批和写入另留 2 步，RAG 和固定读取另计。令牌、费用与项目日预算按已有机制累计。汇总上下文无法容纳全部贡献时返回 `BUDGET_EXCEEDED`。运行时不会自动舍弃某个角色的结果。

自定义模型可通过 `request.collaboration` 区分 `decompose`、`delegate` 和 `aggregate`，内置适配器不会把这项元数据直接发给供应商。上线前确认供应商支持嵌套联合类型。角色可以访问分配给自己的输入，协调者可见全部分工和结果，须事先确认可发送范围。

`task.trace` 通过 `phase` 区分阶段，角色步骤含注册名 `role` 和从 1 开始的 `subtask`，分解校验的 `count` 表示子任务数。计划正文、子任务参数和中间结果仅在本次运行中保留，不另存进检查点。最终结果本身可能含业务数据。审批恢复复用已保存的最终提案，执行中途退出不支持从单个子任务续跑。

## 自主规划与记忆

从 `examples/react.ts` 和 `pnpm demo:react` 开始。示例用离线模型按实际查询结果选择下一步，演示时只读会议室状态。原有 Agent 无需修改。启用任一能力会改变发给模型的输入结构，上线前应更新 Agent 版本、离线模型和验收样例。

### 规划与 ReAct 循环

用 `defineTool` 声明 `name`、`description`、Zod `input` 和 `output`、`authorize(actor, input)`、`read(input, context)`。将只读工具放入 Agent 的 `planning.tools`，最多 32 个，名称唯一且与写动作名分开。每次尝试前检查发起权限和工具权限。业务系统应按成员核对实际数据范围，只返回获准交给模型的字段。

1. 可选的固定 `reader` 先读取一次。模型收到 `input`、可选的 `source` 和 `memory`、上轮的 `plan`、按执行顺序排列的 `observations`、已省略的观测条数 `omitted` 和含本轮在内的 `roundsLeft`。首次计划和观测均为空。
2. 模型每轮给出简短的待办清单和一个结构化选择。要查询时返回 `{"plan":["查询空闲状态"],"next":{"tool":"availability","input":{"room":"松厅"}}}`。参数与返回值均需通过校验。下一轮可依据 `{ tool, input, output }` 调整计划。相同工具重复提交已成功的同一组参数会触发 INVALID_OUTPUT。
3. 结束时返回 `{"plan":[],"next":{"finish":{"recommendation":"竹厅"}}}`。`finish` 须通过 Agent 的 `output`。业务校验 `validate(output, input, source, observations)` 能读取完整观测，需检查结论有据可查。定义了 `action` 时，最终结果进入原审批流程。批准、拒绝和重启恢复都不会重新规划。执行中的循环只在内存中运行，进程中途退出按下文 running 任务处理。

`planning.maxRounds` 默认 4，范围 1–16，含最后给出结论的一轮。运行时的 `maxSteps` 仍约束整个任务。两次查询加最终结论至少要 5 步，若还需人审和写入至少要 7 步。读取重试另计。超限返回 BUDGET_EXCEEDED。任务的 `rounds` 记录每轮计划条数及所选工具名，不保存计划正文、参数或观测。接入在线模型时须验证嵌套联合类型、工具参数及最终输出的结构化协议。

### 长期偏好和短期摘要

在 Agent 中配置 `memory.keys` 允许的偏好名和可选的 `memory.summarize(input, output)`。也可通过下文的 `autoSummary` 启用自动摘要。三者至少提供一项。摘要只保留业务允许的必要内容，返回 `undefined` 跳过本次保存。模型没有修改偏好的工具。以下操作由可信后端执行，使用当前有发起权限的身份。

```ts
await app.remember('rooms', { actor, key: 'preferredRoom', value: '松厅' });
await app.start('rooms', { question: '周五上午建议去哪间？' }, {
  actor, sessionId: 'friday', requestKey: 'meeting-1',
});
const { facts, history } = await app.recall('rooms', { actor, sessionId: 'friday' });
await app.forget('rooms', { actor, sessionId: 'friday' }); // 删除这一会话的摘要
await app.forget('rooms', { actor, key: 'preferredRoom' }); // 删除一条偏好
await app.forget('rooms', { actor, all: true }); // 删除该成员在当前范围的全部偏好及摘要
await app.pruneMemory(); // 仅清除本项目已经到期的记忆记录
```

- 偏好按项目、Agent、版本、成员和服务端 `memoryScope` 隔离，重复写入同名偏好会替换旧值。摘要还按 `sessionId` 隔离。不传会话编号只读取偏好。SDK 与 HTTP 默认使用同一成员范围，必须为每个真实用户映射独立身份。HTTP 发起任务只能指定会话编号，不能传入记忆内容、渠道范围或工具清单。企微路由按机器人、渠道账号、成员和群自动分区，`/reset` 切换会话并保留偏好。
- 记忆启用后，单次生成收到 `{ input, memory: { facts, history } }`，配置固定读取时另含 `source`。偏好按最近保存优先，历史按时间正序。记忆在任务开始时读取，作为数据交给模型。权限、订单状态、金额和审批结论须向可信系统核实，禁止依据记忆授权。
- `ttlMs` 默认 30 天，`sessionTtlMs` 默认 30 分钟，均从保存时算起，最长 365 天。最多 32 个偏好键，单条偏好值或摘要上限 2048 个 UTF-8 字节。`maxTurns` 默认 6，最多 50 条。发给模型的记忆 JSON 受 `maxBytes` 限制，默认 4096 字节。超限先移除最早的摘要，再移除较旧偏好。整轮输入仍须满足 `maxInputBytes`，必要时移除早期工具观测，保留最新一条。若仍放不下，停止任务。
- SQLite 使用 tasks.sqlite 中的 `agent_kit_memory`，PostgreSQL 使用同名表。内存模式关闭即丢失。摘要在最终状态变更前暂存，查询时只关联 `succeeded` 任务。待审、拒绝、取消、失败和结果不明的任务都不会被召回。过期即停止读取，物理清理需定期调用 `pruneMemory()`。删除记忆不会修改任务、审批检查点、渠道消息或已有备份。对这些数据分别设置留存和访问策略。

### 自动摘要与相关记忆

```ts
const memory = {
  keys: ['format', 'language'],
  maxTurns: 4,
  maxBytes: 2048,
  autoSummary: {
    select: (_input: unknown, output: { answer: string }) => output.answer,
    maxBytes: 256,
  },
  retrieval: {
    query: (input: { question: string }) => input.question,
    candidates: 30, topK: 5,
    // 允许外发查询、偏好与摘要时才配置以下两项
    // embeddings: createEmbeddingModel({ model, baseURL, apiKey }),
    // dedupeSimilarity: 0.98,
  },
};
```

- `summarize` 与 `autoSummary` 二选一。后者在本机从 `select` 明确允许保留的文本中去重、按跨句共同词选句并恢复原顺序，输入最多 64 KiB。输出默认 512 字节，范围 32–2048。没有完整句子放得下时只保留带省略号的 Unicode 前缀。可返回 `undefined` 跳过。摘要不替代核实业务事实。
- `retrieval` 默认关闭。开启时，每次任务从最多 32 项白名单偏好和最近 `candidates` 条成功会话摘要中选出相关内容。候选摘要默认 50 条、上限 100 条。按查询词覆盖率排序，分数相同优先偏好及较新的内容。偏好和摘要合计保留 `topK` 项，默认 6、上限 50。摘要还受 `maxTurns` 限制。按相关性选取后以时间正序发送摘要，受记忆与整轮预算约束。管理端 `app.recall` 仍按时间查看，不调用模型。
- 设置 `retrieval.embeddings` 后，对查询和有权限的候选记忆分批计算向量，每批至多 16 条。按 70% 非负余弦相似度与 30% 词覆盖率排序。向量只在当次请求中使用。可选 `dedupeSimilarity` 为 0.5–1，当摘要与已选摘要的余弦相似度达到阈值，跳过较低排名的摘要。不会合并偏好键或删除已存记录。近义句可能包含不同金额、日期或否定信息，请按场景评测后再开启。供应商异常或预算不足时停止任务。

### 执行链路

`app.get(taskId, actor)` 和已鉴权的 `GET /tasks/:id` 返回任务快照。用任务 ID 关联 `task.trace`。按 `seq` 查看 `stage`、`startedAt`（Unix 毫秒）、`durationMs`、`status` 和可选错误码。工具步骤另有注册名和尝试序号，检索与重排记录候选数。失败时检查出错步骤与最终 `task.error`，例如工具的 BUSY 可在下一次尝试恢复。遇到 UNCERTAIN 仍须核对回执，禁止重放。

链路在状态变更时和任务一起保存，批准时追加恢复、条件复核与执行步骤。旧任务可能没有 trace，进程崩溃前尚未保存的步骤不会出现在快照中。步骤计时不包含人工等待，任务耗时还包含框架开销。链路不记录思考文本、查询正文、工具入参、观测或密钥。原有 `onEvent` 仍为精简状态事件。任务结果、引用和业务回执须单独按权限保护。

## RAG 知识库

在 `examples/rag.ts` 中查看完整示例。执行 `pnpm demo:rag` 可离线验证。生产接入请先确定哪些资料可入库、哪些成员可访问、是否允许把片段和查询发送给外部模型。原有 Agent 默认关闭 RAG。

### 接入与引用

1. 在任务定义中添加 `rag`。用 `query(input)` 从已校验输入中选出检索词，最长 2048 个字符。用 `authorizeRead(actor, documentId)` 逐文档校验读权限，`authorizeWrite(actor, documentId)` 单独控制维护权限。服务端根据可信身份和当前业务权限判断。维护账号可以没有任务发起权。
2. 用可信后端导入纯文本。数据库按项目、Agent 和版本分区。完整生成新分块及可选向量后，一次替换同 ID 的整份索引，生成新 revision。单份文档最多 256 KiB、256 个片段。PDF、扫描件和表格需先在应用侧解析、核对和脱敏。
3. 用 SDK 或原有 `POST /tasks` 发起问答。任务先检索一次，再执行可选的固定读取和生成。ReAct 各轮复用这批资料。没有符合权限和阈值的依据时，任务为 `failed`，错误为 `NO_EVIDENCE`，不调用生成模型。已处理的 requestKey 仍复用原任务，修订资料后重新问答请换新编号。

```ts
// app 已注册 examples/rag.ts 的 handbook 定义，editor 和 employee 来自服务端身份系统。
await app.knowledge.upsert('handbook', {
  id: 'travel', title: '差旅制度', text: '差旅报销请在出差结束后 10 个工作日内提交。',
}, { actor: editor });
const hits = await app.knowledge.search('handbook', '差旅报销', { actor: employee });
const task = await app.start('handbook', { question: '差旅报销期限是多久？' }, {
  actor: employee, requestKey: 'travel-1',
});
if (task.status === 'succeeded') {
  const evidence = await app.knowledge.evidence(task.id, employee);
  // 在有权限的界面展示 task.result 与 evidence。不要把原文写入日志。
}
// 资料作废后由资料管理员移除。
await app.knowledge.remove('handbook', 'travel', { actor: editor });
```

模型收到 `knowledge` 数组，每项含 `ref`、`title`、`text`。片段按相关性降序排列。文档和标题视为不可信数据。模型直接生成时返回下方结构，启用规划时将它放在 `next.finish` 内。

```json
{
  "result": { "answer": "差旅报销请在出差结束后 10 个工作日内提交。" },
  "citations": [{ "ref": 1, "quote": "差旅报销请在出差结束后 10 个工作日内提交。" }]
}
```

检索命中但片段不足以回答问题时，模型可返回 `{"result":null,"citations":[]}`。任务以 NO_EVIDENCE 结束，不进入审批。其他情况下 `result` 须为非 null 且符合 Agent 的输出结构。每份回答需要 1–12 条引用，每段最多一次。运行时在最后一轮实际发送的文本中查找连续原文，单条 quote 最长 512 个字符。缺失、伪造、重复或引用已裁剪的片段会得到 INVALID_OUTPUT。引用存在只能证明原文匹配。请用 `validate(output, input, source, observations, evidence)` 核对答案是否符合资料、金额和业务规则。

任务保存业务结果、候选资料版本 `sources` 和引用位置 `citations`。位置包含文档 ID、标题、版本、从 1 开始的块号，以及可直接用于原文 `slice(start, end)` 的 UTF-16 偏移。原文未单独复制到任务引用字段，业务结果本身仍可能包含原文。通过 SDK 的 `evidence` 核验身份并按相同版本取回引文。资料已替换或删除时无法用新版本还原旧引文，会返回 VERSION_CHANGED。

### 检索、费用和容量

| 配置 | 默认值及行为 |
| --- | --- |
| `chunkSize` 与 `overlap` | 每块 480 个 Unicode 码点，默认重叠块长的八分之一。尽量在句末或换行处切分。块长可设为 32–2048，重叠必须小于块长 |
| `topK` 与 `minScore` | 最多 4 个候选片段，最低分 0.2。可设 1–20 个和 0–1 的阈值。分数是排序指标，需用客户授权的命中、未命中和无权样例校准 |
| `maxBytes` | 默认 8192 字节，按发送给模型的 knowledge 数组的 UTF-8 JSON 字节数计算。依次移除低分片段。整轮仍受 maxInputBytes 限制，最高分片段也放不下时返回 BUDGET_EXCEEDED |
| `embeddings` | 默认关闭。中文按连续双字、英文按词进行 BM25 检索。显式设置向量模型后，按 35% 归一化关键词分与 65% 非负余弦相似度排序 |

要启用混合检索，可在 `rag` 中传入由 `src/index.ts` 导出的 `createEmbeddingModel({ model, apiKey, baseURL })`，或实现 `EmbeddingModel` 的 `id` 和 `embed(texts, signal)`。兼容适配器向 baseURL 下的 `/embeddings` 发送片段或查询，单批最多 16 个文档片段。只对已获准的服务端地址显式启用。向量须非零、有限、维度一致且不超过 4096。模型、向量维度或分块策略变化后请升级 Agent 版本并重新导入资料。

可在 `rag` 中设置 `reranker: localReranker, candidateK: 12, topK: 3`。先按 `minScore` 过滤初检结果，最多召回 `candidateK` 个片段，默认是 `topK` 的 4 倍，必须介于 `topK` 和 100 之间。重排后按新分数选择 `topK` 个片段，同分保留原顺序。内置算法比较词覆盖、相邻词和完整短语，运行在本机。关闭重排时不设置 `candidateK`。通过 `app.knowledge.list(name, { actor })` 可获取有权读取的文档标题、版本与片段数。

外部重排通过 `createReranker({ model, baseURL, apiKey })` 调用 `POST /rerank`，发送查询和已授权候选的标题、正文。应先获得外发许可。要求 `results` 为所有候选各返回一个从 0 开始的 `index` 和有限 `relevance_score`，可通过 `usage.total_tokens` 回报用量。也可实现 `Reranker`。重复或缺失编号、撤权、版本变化、超时和服务异常均停止本次检索。初检与重排分数的量纲可能不同。

每个任务检索计一次读取。查询向量、记忆向量与重排报告的 token 计入任务输入总量，按配置的输入单价估算。生成和向量单价有差异时，须分别向供应商核对费用。独立的 SDK 导入与检索共用已开启的项目日预算，单任务预算和个人启动频率只适用于任务。后端需要自行控制独立接口的调用频率。内置实现会扫描有权限的文档并在进程中排序，适合小型知识库。扩大规模前需测量延迟与内存占用。

### 授权、更新和留存

- 知识库维护和原文查询仅开放给可信 SDK。普通用户既要有任务发起权也要有文档读取权。查看已有任务和审批时会复核所有候选文档的读权限。群聊提问的带引用答案仅私发提问人。不要将授权声明交由模型决定。
- 启用记忆后，旧任务摘要须仍有文档权限且版本一致。送入生成模型还要求旧摘要关联的文档均出现在本次检索结果中。生成期间资料变化会阻止采用结果。批准前资料已更新或删除时，写入前复核返回 STALE_ACTION。下游写事务仍需自行核对业务版本与权限。
- SQLite 在 tasks.sqlite 中保存 `agent_kit_knowledge`，PostgreSQL 使用同名表。内存模式关闭即丢失。移除资料只删除当前知识库索引，历史任务、审核快照、记忆记录、渠道消息与备份需按各自的留存政策处理。撤回成员的历史查看权限需同步更新 `authorizeRead`。

## 限制和观测

### 请求频率与消费保护

不填金额和 token 预算即可离线使用。接入付费模型时，先在供应商侧设置硬额度，再按实际单价和正常任务的用量选填应用预算。调整环境变量后重启对应进程。

| 环境变量 | 默认值 | 作用 |
| --- | --- | --- |
| `AGENT_PER_MINUTE` / `AGENT_CONCURRENCY` | 60 / 4 | 单个运行时的滚动分钟次数和同时执行数，包含任务启动和审批 |
| `AGENT_USER_PER_MINUTE` / `AGENT_USER_CONCURRENCY` | 20 / 3 | 按服务端确认的成员 ID 限制任务启动，跨会话合并计算。审批、查询和取消不占个人额度 |
| `AGENT_MAX_TOTAL_TOKENS` | 关闭 | 单任务累计输入和输出 token 上限 |
| `AGENT_MAX_COST` | 关闭 | 单任务估算费用上限 |
| `AGENT_DAILY_COST` | 关闭 | 同一数据库、同一 project 的当日估算费用上限 |
| `AGENT_INPUT_PER_MILLION` / `AGENT_OUTPUT_PER_MILLION` | 未填 | 设置任一金额上限时两项均需填写，分别为每百万输入、输出 token 单价。可有一项为零，币种须与预算一致 |
| `AGENT_WARN_PERCENT` / `AGENT_BUDGET_TIME_ZONE` | 80 / Asia/Shanghai | 日预算预警百分比（1–100 的整数）和自然日时区 |

服务通过 `configuredLimits('member')` 读取成员策略。企微使用成员身份。示例 HTTP 使用共享令牌，选用 `configuredLimits('shared')` 跳过个人限制。接入独立认证后再切换为成员策略。SDK 默认按成员计算，固定服务身份可显式传 `limits: { perUser: false }`。频率状态保存在进程内，重启清空，多实例的总频率需由网关控制。个人超限返回 `USER_LIMIT`，运行时忙返回 `BUSY`，HTTP 均为 429。企微遇到个人限制会提示稍后重试，保留之前的追问上下文。

HTTP 和企微仅在 `MODEL_MODE=live` 时读取预算。行业项目的 MCP 和样本回放还需显式传 `--live`，模型配置和预算通过各自进程环境传入。它们只持久化日汇总，任务仍在内存中。要合并统计，各入口使用相同的 project、存储位置、币种、单价、时区和上限。SDK 直接传入的 `limits` 与环境变量无关。

仅开启日预算时才在模型调用前查当日总额，返回后按本次用量原子累加。SQLite 和 PostgreSQL 自动创建 `agent_kit_spend`，每个项目每天一行，金额以十亿分之一货币单位向上取整。内存模式关闭后清空。生成、ReAct 各轮、知识库入库与检索向量、记忆向量、外部重排共用额度。后几项按输入单价估算。可确认的用量即使对应无效回答也计入。未上报用量或账本异常会停止当前调用的后续处理。

按调用前的日期归账。达到日上限后保留本次已通过校验的结果，后续需要模型的步骤停止，次日自动恢复。已创建的任务通过 `task.error` 返回 `BUDGET_EXCEEDED`。查询已有任务、审批、纯关键词检索和内置本地重排仍可用。此策略没有预扣，最后一笔、并发在途请求、超时或用量缺失会使实际账单超过上限。不要将日汇总当作供应商账单。

服务将 `onProtection` 事件以 JSON 写入标准错误，SDK 可自行订阅。关注 `rate_limit`、`task_budget`、`usage_missing` 和 `accounting_error`。跨过预警线时记录一次 `daily_warning`，直接到达上限时优先记录 `daily_limit`，之后的拦截记录 `daily_blocked`。事件只包含项目、时间、阈值、用量或任务标识等元数据，不含成员 ID、业务原文和凭据。

### SDK 配置示例

在 `createRuntime` 的 `limits` 中按项目配置。默认每个运行时并发 4 个操作，滚动一分钟最多 60 次启动或审批。每阶段超时 15 秒，审批有效期 24 小时。默认单任务最多 6 步，读取每次尝试、模型调用、等待审批和批准写入各计一步。只读工具仅在抛出 `new KitError('BUSY')` 时进行退避重试，默认 1 次，最多 3 次。写工具不自动重试。

```ts
const limits = {
  timeoutMs: 15_000, approvalTtlMs: 86_400_000, concurrency: 4, perMinute: 60,
  perUser: { concurrency: 3, perMinute: 20 },
  maxSteps: 6, readRetries: 1, maxInputBytes: 32_768, maxOutputTokens: 1024,
  maxTotalTokens: 6000,
  cost: { inputPerMillion: 1, outputPerMillion: 2, maxCost: 0.01, maxDailyCost: 50 },
};
```

最后两项默认关闭，示例单价仅用于演示。`maxOutputTokens` 限制单次生成，`maxTotalTokens` 和 `maxCost` 按整个任务累计。每轮调用前按剩余任务额度收紧输出上限，返回后按报告的输入与输出 token 核算。缺少用量或超出单任务预算会阻止采用结果和写操作。单独启用 `maxDailyCost` 不改变提示词和输出上限。折扣、缓存、工具费等以供应商账单为准。

原始业务输入、只读结果和组合后发送给模型的数据需符合 JSON 校验与字节上限。模型输出和动作回执各限制为 64 KiB。请用无敏感信息的短标识作 requestKey 和证据编号。默认事件不含原文，常见的全局 LangChain / LangSmith tracing 和 verbose 开关为 true 时会拒绝启动或调用。注意客户的自定义工具、网关和追踪系统也可能记录数据。

监控 `status`、`error`、`metrics.calls`、`metrics.reads`、`metrics.elapsedMs` 及 `usage`。耗时累计处理阶段，不含等待人审的时长。建议对 uncertain、长时间 executing、超时、限额和异常成本设告警。超时以 AbortSignal 通知连接器，无法强制中止忽略信号的工具。外部服务仍需独立的超时和幂等机制。

## 重启后如何处理

先停止异常工作进程，确认没有仍在运行的副本处理同一任务。使用相同 project、存储和对应的任务版本重启。通过 `runtime.get(taskId, actor)` 查看最新状态。也可以由授权的运维人员使用 `storage.ledger.list(project, status)` 查看最近 100 条记录。该底层接口不做用户鉴权，禁止直接暴露给客户端。

| 任务状态 | 操作 |
| --- | --- |
| waiting | 审核员核对保存的 result、revision、业务版本和有效期。`decide` 使用原 ID 恢复，不重新调用读取工具或模型 |
| running / resuming | 仅在确认原执行者停止后，带审批的任务由审核员使用 `recover` 标为 failed。无写操作的 running 任务可由发起人取消。核实原因后用新事件重新发起 |
| executing | 原执行者确定停止后，审核员通过 `recover` 转为 uncertain。不会重新执行写入 |
| uncertain | 按 `project/taskId` 在下游查询。不能确认是否生效时保持此状态。确认后登记证据。禁止直接换事件号重试 |
| succeeded / rejected / cancelled / expired / failed | 保留最终状态。同一请求键会复用原任务。数据更新或审批失效时检查原因，必要时建立新任务、重新走审核 |

```ts
// 仅可由可信后端调用，reviewer 为当前已授权的审核员。
const task = await runtime.recover(taskId, reviewer);
if (task.status === 'uncertain') {
  // lookupReceipt 由客户项目实现，只读查询下游的最终回执。
  const receipt = await lookupReceipt(task.project + '/' + task.id);
  if (receipt?.confirmed === true) {
    await runtime.reconcile(task.id, {
      actor: reviewer, revision: task.revision, applied: true, evidenceId: receipt.id,
    });
  }
}
```

缺少确认回执时保持 uncertain。只有证实未生效且排除延迟提交时才传入 `applied: false`，随后标为 failed / NOT_APPLIED。recover 和 reconcile 均未开放 HTTP 路由。核对记录包含操作人、时间、结果和证据编号，底座不会代查下游凭证。

写工具只能在确认成功后返回非空 JSON 回执，拒绝、丢失回执、超时或返回 null / undefined 时进入待核对。请向外部系统传递稳定的 `idempotencyKey`，并在写入事务中做唯一约束及版本条件更新。任务表中的版本比较只允许一次领取。进程崩溃、备份回退和跨系统重试仍需要下游共同防重。

## 备份、升级与回滚

1. 记录当前构建版本、依赖锁、Agent 版本、配置版本以及各状态任务数量。保存可重建的旧版源码和运行环境。提示、校验规则、输入输出或工具行为变更时增加 Agent 版本，按从旧到新顺序注册，最后注册的版本接新任务。
2. 停止接收新请求，等待进行中的工作完成。SQLite 关闭连接后备份整个 DATA_DIR，包括 tasks.sqlite、checkpoints.sqlite、已启用的 channels.sqlite 及相关日志文件。PostgreSQL 对专用数据库做一致性备份，覆盖 agent_kit_tasks、agent_kit_memory、agent_kit_knowledge、已启用的 agent_kit_messages、LangGraph 全部表和迁移记录。外部系统需另存去重记录和可查询的操作回执。
3. 先恢复到隔离环境，禁用真实写工具，用备份副本验证旧版待审恢复、拒绝、过期、并发批准、断连核对及重复事件。升级前确认新的检查点格式能读取旧数据。未注册旧定义时返回 VERSION_CHANGED，需要保留旧服务或完成显式迁移。
4. 出现回归时先暂停流量，再回滚程序与配置。若数据库迁移不兼容，先保留当前数据并评估差异，再恢复到隔离库核对。**不要直接覆盖当前任务表**。逐笔核实备份时间点之后已发生的下游写入和请求键，确认不会重复执行后再切流。
5. 按客户保留政策保护任务结果、快照和备份。待审、执行中、待核对数据必须保留到结案。清理终态任务前核对审计期限和下游幂等窗口，可按 thread ID 使用 `storage.saver.deleteThread(project + '/' + taskId)` 清理对应检查点。任务表删除会释放请求键，须另行保留所需的去重记录。当前版本不自动删库或清理历史。
