# starter-agent

在原工作中按需提取文本字段，核实后由员工照常办理。本模板仅提供只读建议。先和一线人员填写[试点验收表](WORKFLOW.md)，记录原有耗时和常见错误。

使用 Node.js 24.13+ 的 24 系列和 pnpm 10.30.3。

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm demo
pnpm eval
pnpm demo:wecom
```

如需测试自己的材料，准备 UTF-8 的 data/sample.txt，每行一项「字段名：值」，运行 `pnpm assist --stdin < data/sample.txt`。使用脱敏数据，避免把材料提交到 Git。演示和标准输入命令只在本地运行，无法识别任意自然语言。每次处理一笔材料，原文行号从 1 开始，空行也计数。未提取不代表事实不存在，多个不同值须人工核对。

修改 `examples/profile.json` 的标题、版本和字段即可适配新场景，字段名及别名必须唯一。示例值仅用于本地演示和测试，不能包含客户资料。修改后递增版本，同步更新 `tests/cases.json` 和 `activepieces.example.json`，重新运行测试和构建。需要查询外部数据或自定义规则时从 `examples/agent.ts` 开始。

## 样本回放

`pnpm eval` 默认在本地回放 tests/cases.json。自有脱敏样本放入 data/cases.json，执行 `pnpm eval data/cases.json`。每批 1 到 50 条，每条 expected 列出所有字段及去重的预期原文值，无值写空数组。报告只输出统计及不匹配的样本序号。matched 是整条一致数，failed 是执行失败数，missing 和 unexpected 分别统计成功执行样本中漏提、多提的值。存在不匹配时命令退出码为 1。验证外部模型须先确认授权并配置 live，再显式运行 `pnpm eval data/cases.json --live`。模型只收到待提取材料和字段说明。

## 按需接入

运行 `pnpm demo:react` 可独立体验[多轮查询、长期偏好和会话摘要](examples/react.ts)。演示使用临时 SQLite。行业提取任务默认关闭规划和记忆，避免把上一笔材料带入当前核对。

运行 `pnpm demo:rag` 可独立体验[知识库问答](examples/rag.ts)。行业提取任务继续只核对当前材料，需要查阅手册时可单独注册问答 Agent。文档权限与引用校验见[运维手册](OPERATIONS.md#rag-知识库)。

运行 `pnpm demo:desktop` 离线体验跨应用核对和审批后填草稿。真实桌面接入见[运维手册](OPERATIONS.md#可选桌面操作)，默认不启动桌面执行器。

运行 `pnpm demo:multi-agent` 可独立体验[多 Agent 协作](examples/dispatch.ts)。模拟订单按需分给库存、物流角色核对。行业提取任务仍保持单次生成。协作配置见[运维手册](OPERATIONS.md#多-agent-协作)。

- HTTP 使用 `examples/server.ts`。复制 .env.example 为 .env，按[运维手册](OPERATIONS.md)配置两个不同的 32–128 位随机令牌。运行 `pnpm build && pnpm start`，向 `POST /tasks` 发送 JSON，使用 `Authorization: Bearer <RUN_TOKEN>`。请求体形如 `{"agent":"starter-agent","requestKey":"demo-1","input":{"text":"字段名：值"}}`，替换为配置中的字段。每次新请求换编号，重试沿用原编号。只有 task.status 为 succeeded 才查看 task.result.fields，数据仍需核实。
- 企微使用[企微手册](WECOM.md)中的内部智能机器人私聊配置。此模板禁用群、审核人、通知 Webhook 和 /draft，对应环境变量保持空白。演示不会联网，`pnpm wecom` 会实际连接并回复。请勿发送未获授权的材料。
- HTTP 和企微默认使用本地标签匹配。只有显式设置 MODEL_MODE=live、MODEL_BASE_URL、MODEL_NAME 和 MODEL_API_KEY 才使用外部模型处理文本。先确认数据授权和模型兼容性。示例认证不能直接用于生产。任务结果和企微消息会落库，须设访问控制、留存和清除办法。
- OpenClaw 使用 `openclaw.example.json`。先构建，再将示例中的路径改为本项目 dist/examples/mcp.js 的绝对路径，按需指定 Node 的绝对路径。合并 mcp.servers 配置，运行 `openclaw mcp probe starter-agent --json`。单账号本地 stdio 仅暴露 review_text，参数为 text，默认本地匹配。使用 live 须单独为该进程提供已授权的模型配置并在 args 末尾添加 --live。上层助手自身可能向模型传送材料，部署前核实主机、账号与数据范围。请勿让两个入口同时消费同一企微机器人。
- Activepieces 可参考 `activepieces.example.json` 配置 HTTP 节点参数。在平台的凭据字段设置运行令牌，替换 url、事件编号和材料。示例地址仅适用于同机进程。跨主机使用受控 HTTPS，避免在运行历史中记录敏感数据。仅处理成功任务的候选值，失败或缺少依据时交还员工核对。
- 已有 Playwright 环境可用 `examples/page.ts` 的 readPageFields 读取指定文本。由客户代码提供已登录的隔离会话、记录标识、字段定位和授权函数。只有获准展示的字段才可配置。浏览器不接受模型指定的地址、路径或选择器。
