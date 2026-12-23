# 五层架构与行业项目接入指南

本版先解决一线员工核对资料时常见的工作。输入一笔材料，按行业字段列出原文、行号、缺失和多值，交给原岗位核对。保留原系统、交接和审批。查订单、提交报价等涉及客户系统的任务要单独接入。详见[试点验收表](workflow-brief.md)和[长期架构](delivery-architecture.md)。

## 五层怎样组合

| 层 | 本版可运行的部分 | 接入边界 |
| --- | --- | --- |
| 交互 | [企微 SDK](wecom.md) 内部机器人私聊、终端、OpenClaw MCP 工具、[HTTP](../src/http.ts) | 网页或桌面应用通过可信后端调用。OpenClaw 和 Kit 的企微入口选其一。个人微信、微信客服和原生桌面客户端未随包交付 |
| 工作流 | 原系统按需发起任务，Activepieces HTTP 节点可用生成的参数示例 | 调度、人员和进度仍由客户系统或已有流程维护。示例只发送一次只读请求，无新定时任务 |
| AI 能力 | [行业助手](../src/assistant.ts)、OpenClaw 工具调用、[LangChain 兼容模型](../src/model.ts) | 只有明确启用 live 才由 Kit 调模型。默认按标签本地匹配。上层助手的模型、技能及记忆由其管理员配置。本版不接入 Hermes |
| 执行 | [只读 MCP](../src/mcp.ts)、文本输入、[Playwright 字段读取](../examples/page.ts)、客户 API 接口扩展 | 不向模型开放文件路径、通用终端、任意页面或电脑操作。Computer Use 需要在目标设备另行授权和验收 |
| 可靠性 | [任务运行时](../src/runtime.ts)的授权、去重、预算、超时、事件、SQLite 和 PostgreSQL，[样本回放](../examples/evaluate.ts) | 行业助手不注册写操作。通用版保留 LangGraph 待审、重启恢复与写入核对。审批场景单独验收 |

五层对应职责，部署时仅启用实际需要的入口。默认不需要安装 OpenClaw、Activepieces、Playwright 或向量库。

```mermaid
flowchart LR
  U["员工原有步骤"] --> C["企微私聊或本地终端"]
  U --> O["OpenClaw"] --> M["MCP · review_text"]
  U --> P["现有系统或 Activepieces"] --> H["HTTP · POST /tasks"]
  C --> R["客户项目 · 读取行业配置并校验输入"]
  M --> R
  H --> R
  R --> L["本地匹配或已授权模型"]
  L --> V["校验字段、行号和候选值"]
  V --> E["员工核对后按原流程办理"]
  V -->|失败| F["按原方式处理"]
```

## 生成首个项目

底座使用 Node 24.13 至 24.x 和 pnpm 10.30.3。先在仓库根目录安装依赖。以下命令适用于全新目录。

```sh
pnpm install --frozen-lockfile
pnpm new --list
pnpm assist freight
pnpm new ../freight-assistant --template freight
cd ../freight-assistant
pnpm install --frozen-lockfile
pnpm test
pnpm demo
pnpm eval
pnpm demo:wecom
```

可选择 [freight](../profiles/freight.json)、[manufacturing](../profiles/manufacturing.json) 或 [retail](../profiles/retail.json)。省略选项仍生成通用摘要示例。生成物包含源码、锁文件、运维手册与测试，不会自动跟随上游更新。

### 新行业只需先定义一份 JSON

以下为维修工单示例。把内容保存为项目根目录下的 maintenance.json。配置由项目维护人员提供，不能从对话或 HTTP 请求动态指定。

```json
{
  "title": "维修 · 核对设备工单",
  "version": "1",
  "fields": [
    { "name": "设备编号", "aliases": ["设备ID", "ID"], "example": "EQ-001" },
    { "name": "故障现象", "aliases": ["故障"], "example": "显示屏闪烁" }
  ]
}
```

```sh
printf 'ID: EQ-001\n故障：无法启动\n故障现象：显示屏闪烁\n' | pnpm assist --profile ./maintenance.json --stdin
pnpm new ../repair-assistant --profile ./maintenance.json
```

示例会保留两条故障描述及各自行号。字段按配置顺序输出。每份配置支持 1 至 10 个字段，每字段最多 8 个别名，名称和别名大小写不敏感且不能重复。示例仅填虚构数据。禁止附加执行脚本、角色、密钥或任意动作。详见[校验定义](../src/profile.ts)。

- 每次输入一笔纯文本，最多 8,000 个 UTF-16 代码单元，企微单条另限 4,096。每字段最多 12 个不同候选值，单值最长 120。超限时拒绝处理或返回失败，不静默选取第一个值。
- 默认识别每行一个「字段名：值」，支持中英文冒号。行号按传入工具的文本计算，空行计数。企微会去掉首尾空白。离线模式遇到无标签的自然语言可能全部返回「未提取」。
- 模型输出必须符合字段顺序、行号和原文，不能遗漏已明确标记的冲突值。原文存在仍可能对应错业务对象，须人工核实。结果只用于辅助，工具不自动发送或登记。
- 修改生成项目中的 examples/profile.json 后递增版本，同时更新 tests/cases.json 和演示请求。取数、字段间规则或审批超出声明式配置时，在客户项目的 examples/agent.ts 使用 [defineAgent](../src/runtime.ts) 扩展。

## 选择入口

### 企微或现有应用

生成项目运行 `pnpm demo:wecom` 模拟内部私聊。真实连接前按 WECOM.md 设置机器人和成员名单，保持审核人、群、Webhook 为空。若由 OpenClaw 官方渠道插件接收企微消息，同一个 Bot ID 不再启动 Kit 消费进程。带有个人数据的助手不要使用共享群上下文。

HTTP 服务按生成项目的 README.md 配置令牌后启动。客户应用在服务端验证真实身份。示例只提供固定操作员和审核人身份，不适合多人直接共享。生产接入沿用客户身份系统，按客户隔离数据库。任务记录和消息可能包含原文片段，须执行[运维手册](operations.md)中的留存和访问控制。

### OpenClaw 调用本地 MCP

在生成项目执行 `pnpm build`。把 openclaw.example.json 下的 mcp.servers 项合并进独立的测试配置，替换 Node 和 dist/examples/mcp.js 的绝对路径。启动命令直接使用 node，避免向协议标准输出写入构建日志。OpenClaw 2026.12.18 需要 Node 24.16 及以上的 24 系列或符合上游要求的更高版本，测试使用 24.24.0。

```sh
openclaw mcp probe freight-assistant --json
```

该项目应只列出 `freight-assistant__review_text`。仅传 `{"text":"提单号：DEMO-1024\nETA: 2027-01-16"}`，保留原始换行。工具返回 structuredContent.fields 和等价文本，isError 时改为手工核对。需要限制助手其他工具时，另在 OpenClaw 中配置工具策略。根仓库也可在构建后通过 `node scripts/mcp.mjs freight` 启动标准输入输出服务。

此入口是本机单一可信调用方的纯文本工具，每次调用使用临时内存记录，不能读取其他任务或批准写入。不信任模型提供的身份或角色。客户数据查询应从已认证的服务端另行接入。工具默认本地匹配，启用模型必须同时传 --live 和获授权的模型环境变量。即使工具离线，OpenClaw 的上层模型仍可能收到材料及结果，需要独立审查。

### Activepieces 或已有工作流

生成的 activepieces.example.json 是 HTTP 节点参数示例，适配 @activepieces/piece-http 0.13.8。将地址换为工作进程可以访问的受控服务，容器中的 127.0.0.1 指向容器自身。令牌通过平台凭据注入，严禁给该节点审核令牌。将 input.text 映射到获准处理的字段，requestKey 使用项目内唯一且在重试时稳定的事件编号。共享的示例编号只用于一次演示。

先判断 HTTP 状态，再检查 body.task.status。仅 succeeded 时展示候选值。冲突、超时、失败或缺乏依据时，保留原工作方式。审批项目中的 uncertain 需核实下游回执。检查执行历史及错误日志，避免保存敏感材料。完整编辑器和 Worker 由客户按需部署。

### Playwright 读已有网页

使用客户应用自己管理的浏览器。按客户与员工隔离登录态，校验目标页面、实际账号、当前记录和可见字段，再将可信 Locator 交给 [readPageFields](../examples/page.ts)。它在读取前后调用授权函数并复查记录号，返回可供同一助手使用的 text。页面应稳定，读取前后检查不能代替业务系统的原子快照。业务接口可用时优先用接口。区域截图仅在合成页面验证，工具不会把员工屏幕或图片发送给模型。

## 何时可以交付

1. 在 data/cases.json 中准备经批准的脱敏样本，格式参照生成的 tests/cases.json。每条列出输入和所有字段的预期值数组。正常、缺失、冲突、旧消息和格式变化分别覆盖。执行 `pnpm eval data/cases.json`。默认样例仅证明代码可以运行。
2. 确认模型数据范围后设置 MODEL_MODE、MODEL_BASE_URL、MODEL_NAME 和 MODEL_API_KEY，执行 `pnpm eval data/cases.json --live`。对比整条匹配、漏提、多提和失败。命令仅报告统计和样本序号，有不一致即以非零状态退出。
3. 查看[验收记录](verification.md)区分模拟与真实系统。用测试身份小范围试用，计入复核、纠错和回退时间。收益或质量未达到事先约定时继续手工核对。改变审批、自动推送和业务写入分别决策。
