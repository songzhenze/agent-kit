# starter-agent

独立 TypeScript 项目。修改 `examples/agent.ts` 里的输入输出、系统提示、权限和离线样例。修改任务定义后递增版本。新增字段请同步更新 `tests/agent.test.ts` 与演示输入。

使用 Node.js 24.13+ 的 24 系列与 pnpm 10.30.3。

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm demo
```

`pnpm demo` 只用离线模拟，返回文本截取结果。HTTP 入口为 `examples/server.ts`。复制 `.env.example` 为 `.env`，分别生成两个不同的 32–128 位随机令牌。保持密钥只在服务端，执行 `pnpm build && pnpm start`。

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

`POST /tasks` 使用 `Authorization: Bearer <RUN_TOKEN>` 和 `Content-Type: application/json`。示例请求体为 `{"agent":"starter-agent","requestKey":"sample-1","input":{"text":"演示内容"}}`。根据响应中的 task.status 判断结果。`GET /tasks/<id>` 查状态。`POST /tasks/<id>/cancel` 取消。添加需要审批的写工具时，由审核员通过独立令牌调用 `POST /tasks/<id>/decision`，提交布尔值 approve 和当前 revision。

服务默认离线，显式配置 MODEL_MODE=live、MODEL_BASE_URL、MODEL_NAME、MODEL_API_KEY 才发送业务输入。默认 jsonSchema，也可选 functionCalling。真实模型要验证兼容性和数据授权。示例使用固定角色，生产需替换身份验证、配置 HTTPS、设置数据保留和备份策略。开发使用本地 data 目录。生产需要为每个项目单独配置 PostgreSQL DATABASE_URL，库中会保存任务结果及检查点。写操作失败进入 uncertain 状态后应查下游回执，不要盲目重发。

本工程带有底座源码快照与锁文件，移动后可独立构建。不要提交 .env 或数据目录。

接入真实系统前参阅[运行、恢复和交付手册](../docs/operations.md)。

运行 `pnpm demo:react` 可体验[自主规划与长期记忆](examples/react.ts)。示例使用离线模型和临时 SQLite，演示首选会议室被占用后改查备选。按需在业务 Agent 上启用 `planning` 和 `memory`，默认摘要任务保持单次生成。

运行 `pnpm demo:rag` 可体验[带原文引用的知识库问答](examples/rag.ts)。按[运维手册](../docs/operations.md#rag-知识库)配置文档权限、分块、检索和可选的向量模型。

运行 `pnpm demo:desktop` 离线体验跨应用核对和审批后填草稿。真实桌面接入见[运维手册](OPERATIONS.md#可选桌面操作)，默认不启动桌面执行器。

运行 `pnpm demo:multi-agent` 可体验[多 Agent 协作](examples/dispatch.ts)。协调者按订单拆分库存和物流核对任务，结合只读结果给出发货建议。按[运维手册](../docs/operations.md#多-agent-协作)配置角色、权限和步数。

## 企业微信机器人

运行 `pnpm demo:wecom` 可离线验证摘要、补充内容和审批。接入内部智能机器人时参阅[企微配置与验收](WECOM.md)，按需运行 `pnpm build && pnpm wecom`。启用审核后写入本地示例草稿库，上线前替换为客户自己的业务逻辑。
