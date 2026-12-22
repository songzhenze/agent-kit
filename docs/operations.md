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

## 限制和观测

在 `createRuntime` 的 `limits` 中按项目配置。默认每个运行时并发 4 个操作，滚动一分钟最多 60 次启动或审批。每阶段超时 15 秒，审批有效期 24 小时。默认单任务最多 6 步，读取每次尝试、模型调用、等待审批和批准写入各计一步。只读工具仅在抛出 `new KitError('BUSY')` 时进行退避重试，默认 1 次，最多 3 次。写工具不自动重试。

```ts
const limits = {
  timeoutMs: 15_000, approvalTtlMs: 86_400_000, concurrency: 4, perMinute: 60,
  maxSteps: 6, readRetries: 1, maxInputBytes: 32_768, maxOutputTokens: 1024,
  maxTotalTokens: 6000,
  cost: { inputPerMillion: 1, outputPerMillion: 2, maxCost: 0.01 },
};
```

最后两项默认关闭，示例单价仅用于演示。三项金额须使用同一币种。输出上限会在调用前按预算收紧，返回后按报告的输入与输出 token 核算。启用总量或金额限制时，缺少用量或超限会阻止采用结果和写操作。已发出的请求仍可能计费。折扣、缓存、工具费等以供应商账单为准。硬性总支出上限需在模型网关或供应商侧配置。多实例需配置全局限流。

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
2. 停止接收新请求，等待进行中的工作完成。SQLite 关闭连接后备份整个 DATA_DIR，包括 tasks.sqlite、checkpoints.sqlite、已启用的 channels.sqlite 及相关日志文件。PostgreSQL 对专用数据库做一致性备份，覆盖 agent_kit_tasks、已启用的 agent_kit_messages、LangGraph 全部表和迁移记录。外部系统需另存去重记录和可查询的操作回执。
3. 先恢复到隔离环境，禁用真实写工具，用备份副本验证旧版待审恢复、拒绝、过期、并发批准、断连核对及重复事件。升级前确认新的检查点格式能读取旧数据。未注册旧定义时返回 VERSION_CHANGED，需要保留旧服务或完成显式迁移。
4. 出现回归时先暂停流量，再回滚程序与配置。若数据库迁移不兼容，先保留当前数据并评估差异，再恢复到隔离库核对。**不要直接覆盖当前任务表**。逐笔核实备份时间点之后已发生的下游写入和请求键，确认不会重复执行后再切流。
5. 按客户保留政策保护任务结果、快照和备份。待审、执行中、待核对数据必须保留到结案。清理终态任务前核对审计期限和下游幂等窗口，可按 thread ID 使用 `storage.saver.deleteThread(project + '/' + taskId)` 清理对应检查点。任务表删除会释放请求键，须另行保留所需的去重记录。当前版本不自动删库或清理历史。
