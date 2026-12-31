# 通用 Agent 技术底座 · JS / TypeScript 框架选型与架构提案

2026 年 12 月 22 日 · 方案 A 已确认并已实现

本文记录现有 TypeScript 运行时的选型。新项目先看[五层架构与接入指南](industry-starter.md)和[跨行业工作流架构提案](delivery-architecture.md)。

第二阶段增加了[可选企微渠道](wecom.md)。渠道负责可信账号映射、消息去重、会话和回复队列，任务与审批仍由原运行时管理。下方架构图和第一阶段验收范围保留初版设计。

运行时现可按 Agent 开启[规划循环与记忆](operations.md#自主规划与记忆)。[生成模块](../src/generation.ts)在生成阶段根据观测选择只读工具，共用时间、步数与费用上限。审批图只接收已通过最终校验的结果。[记忆模块](../src/memory.ts)通过任务库保存成员偏好和应用摘要，按任务状态筛选可召回内容。

[知识库](../src/knowledge.ts)按项目、Agent 和版本保存文档分块及可选向量。发起任务时先检查文档权限，再做[检索和排序](../src/retrieval.ts)。同一轮规划使用同一批候选资料。生成模块验证引用原文，运行时在审批执行前重新检查资料版本。详见[RAG 接入说明](operations.md#rag-知识库)。

新项目选型先看[开源 Agent 平台调研与接入验证](agent-platform-research.md)。先判断现成产品能否独立交付，再决定是否需要下文的 TypeScript 运行时。

## 多 Agent 协作的执行路径

[协作模块](../src/collaboration.ts)在单个任务的生成阶段组合协调者和只读角色。配送订单需要核对库存和物流，自提订单跳过物流角色。[完整示例](../examples/dispatch.ts)可用 `pnpm demo:multi-agent` 复现。

```mermaid
flowchart TD
  A["start · 身份、版本、去重与预算"] --> B["协调者根据原始输入生成分工"]
  B --> C["整份计划校验 · 角色、参数、权限与业务覆盖"]
  C --> D["取下一项任务，隔离角色上下文"]
  D --> E["独立生成或 ReAct 只读查询"]
  E --> F["核对角色输出与工具观测"]
  F -->|还有任务| D
  F -->|全部完成| G["协调者汇总贡献，可结合 RAG、记忆与固定资料"]
  G --> H["最终结构、引用和业务校验"]
  H -->|只读| I["返回结果"]
  H -->|有写动作| J["LangGraph 审批原提案，复核后执行"]
```

角色按序执行，复用同一计量器、取消信号和截止时间。运行时为后续角色、汇总及审批预留最少步数。任一环节失败即停止，检查点只保存审批所需状态。可在任务 Trace 中定位出错的角色和步骤。当前不支持子任务并行、递归委派或从任意子任务恢复。详见[接入与权限边界](operations.md#多-agent-协作)。

## 框架选型

本文件保留选型调研与边界。可运行实现、命令和验证证据见[项目说明](../README.md)和[运维手册](operations.md)。当前代码采用 LangGraph.js + LangChain.js，货代场景仅作为未来独立项目的扩展验证，不写入底座。

**推荐以 LangGraph.js 1.x 负责需要暂停、审批和恢复的任务，按需使用 LangChain.js 的模型、工具及结构化输出接口。** 普通单次问答只走模型接口。保留 Mastra 作为对照方案，第一版只采用一种编排框架。

选型优先考虑工作室交付多个独立客户项目的成本。每个客户都应能自托管、替换模型、带走源码，并在新版本上线时继续处理旧任务。若首批项目以快速演示和一体化调试为主，Mastra 可能更省开发时间。两者的实际开发时间和恢复表现需要用同一组测试确认。

![独立应用和通用底座之间的边界](architecture.png)

## 1. 五条可行路线

以下比较针对 JavaScript 和 TypeScript 版本。关注工具执行、状态持久化、人审、维护政策、自托管和交接。未把 Python 专属功能计入选型。

| 方案 | 成熟能力与适合的任务 | 使用成本和边界 |
| --- | --- | --- |
| **LangGraph.js + LangChain.js** | 图编排支持确定性步骤、模型决策、持久检查点和人工中断。LangChain 的 `createAgent` 可复用其运行机制。适合跨天审批、分支和失败恢复 | 需要自己定义状态、接入数据库、管理任务执行和权限。图节点恢复时可能从头重跑。核心 MIT，官方有 1.0 长期支持政策 |
| **Mastra** | 原生 TypeScript，集成 Agent、工作流、Studio、评测和可观测能力。标准工作流支持快照、挂起与恢复。适合小团队快速做出可演示项目 | 独立的 Durable Agents 功能仍标为 Beta，这个标记不适用于整个框架。核心 Apache-2.0，`ee/` 下的企业功能涉及单独生产授权 |
| **Vercel AI SDK** | 模型适配、结构化输出、流式交互和工具审批。面向聊天产品时很有吸引力 | `ToolLoopAgent` 默认在内存执行。长期运行可接 `@ai-sdk/workflow` 的 `WorkflowAgent` 和 Workflow 运行环境。自托管需考虑任务执行与存储。核心 Apache-2.0 |
| **OpenAI Agents SDK for TypeScript** | 工具、交接和审批接口直接。可以序列化 `RunState` 并在服务端恢复，支持替换模型提供方 | 存储、版本兼容、审批鉴权和原子消费由应用负责。换模型后要逐项核验工具能力。核心 MIT |
| **Google ADK for TypeScript** | 原生 TS、图式工作流、`RequestInput` 和数据库会话服务。Google 工具及多 Agent 项目可优先考察 | 会话持久化和故障恢复需分开验收。若不依赖 Google 生态，应先验证目标模型和运行环境。核心 Apache-2.0 |

### 为什么首选 LangGraph.js

1. **可靠性有明确的验证路径。** 通过持久检查点保存任务进度，模型生成、等待批准、实际写入分别作为独立步骤。对需要等待人工数小时的流程，不必让浏览器一直连接。
2. **长期维护可规划。** 根据[官方发布政策](https://docs.langchain.com/oss/javascript/release-policy)，LangGraph 1.0 和 LangChain 1.0 均列入 LTS。2.0 发布后，1.0 至少维护一年。此承诺不能自动推及所有模型适配包和实验接口。
3. **保留交付选择。** 可在客户自己的 Node 服务与 PostgreSQL 中运行。生产环境不强制依赖特定模型、托管平台或云端追踪服务。简单任务直接调用模型，默认使用内存任务表。
4. **最强备选是 Mastra。** 两者的工作流都能落库并恢复。如果同一验收样例在 Mastra 稳定接口上能用更少的自维护代码实现，且无需企业特性，值得调整首选。没有实测依据支持“某框架性能更高”或“能节省固定百分比工时”。

### 维护与采用信号

| npm 包 | 查询时 latest | 对应发布日期 | 近 90 天发布数 | 30 天下载量 |
| --- | --- | --- | ---: | ---: |
| [@langchain/langgraph](https://www.npmjs.com/package/@langchain/langgraph) | 1.8.1 | 12 月 14 日 | 23 | 22,536,844 |
| [langchain](https://www.npmjs.com/package/langchain) | 1.6.13 | 12 月 18 日 | 21 | 17,416,315 |
| [@mastra/core](https://www.npmjs.com/package/@mastra/core) | 1.91.0 | 12 月 18 日 | 23 | 15,169,804 |
| [ai](https://www.npmjs.com/package/ai) | 7.1.17 | 12 月 21 日 | 193 | 202,040,031 |
| [@openai/agents](https://www.npmjs.com/package/@openai/agents) | 0.25.0 | 12 月 21 日 | 9 | 9,214,768 |
| [@google/adk](https://www.npmjs.com/package/@google/adk) | 2.7.0 | 12 月 18 日 | 7 | 2,074,231 |

数据来自 [npm 查询快照和复核链接](npm-snapshot.json)。发布数统计 2026-09-23 至 2026-12-21 UTC 发布、查询时仍在册且未标记废弃的 x.y.z 版本，含 0.x。下载量为 npm API 返回的 2026-11-21 至 2026-12-20 数据，包含间接依赖和自动构建。包的用途不同，下载量不能换算成生产客户数、故障率或市场份额。版本号只作选型参考，正式采用前需锁定相互兼容的依赖，并保留所用组件的授权声明。

## 2. 建议架构

**独立代码库，首版采用模块化单体。** 一套 Node.js 24 + TypeScript + pnpm 工程，按客户独立构建、配置和部署。可通过 SDK 嵌入应用，也可以启动一个 HTTP 服务。官网继续独立运行。默认每个客户使用独立存储和密钥，先避免共享数据库的多租户复杂度。

| 模块 | 应复用的能力 | 明确边界 |
| --- | --- | --- |
| 任务接口 | 启动、查状态、取消、审批、恢复，生成任务 ID，校验输入和输出 | 调用方只提交任务参数，不能指定任意代码、系统提示或内部状态编号 |
| 运行时 | 用 LangGraph 组合模型、只读工具、条件分支、暂停与恢复。简单任务直接调用模型 | 不自建调度语言，不强制每个任务都用多 Agent 或向量库 |
| 模型与工具适配 | 复用成熟的模型客户端。工具声明输入输出、读写权限和超时。按任务选择可用工具 | 外部系统的字段、接口、权限映射和业务校验留在项目中。不得把未授权数据转发到备用模型 |
| 可靠性和审批 | 时间、步数、并发和成本上限，动作内容快照、操作去重、审批记录、异常核对 | 身份来自可信服务端。工具执行前重新校验审批对象、权限、有效期及业务版本 |
| 状态与观测 | 开发用内存或 SQLite，生产用 PostgreSQL。保存进度和必要审批信息，记录耗时、调用次数、错误码和可用的 token 用量 | 会话历史、检查点和写操作记录各有用途。日志默认不记录原文，持久化内容另设访问与清理策略 |
| 开发与交付 | 一个新项目生成命令，配套离线模型、模拟工具、回归样例、部署和恢复说明 | 客户代码只依赖底座公开接口，不修改底座来增加业务场景 |

### 创建一个新 Agent 时开发者需要提供什么

| 项目提供 | 示例 |
| --- | --- |
| 任务定义 | 唯一名称、版本、输入输出结构、模型能力要求、提示词 |
| 处理逻辑 | 单次生成、资料检索或多步流程。金额、时间、权限等确定性规则用代码校验 |
| 可用工具与策略 | 哪些工具可以读，哪些需要审批，谁能批准，批准后允许修改什么 |
| 验收样例 | 正常、缺资料、模型返回错误、工具异常和人工拒绝等用例 |

首版以 TypeScript 函数、Zod 校验结构和普通配置表达以上内容。复用 LangGraph 原生能力，框架专属类型仅在编排模块中出现。开发者不需要为新项目再写模型请求、审批存储、限流、重试和日志。

### 可靠性设计

- **先校验再执行。** 只有通过结构与权限校验的输入才能进入任务。模型返回的内容视为建议，工具执行必须经过服务端授权和参数校验。
- **有副作用的操作单独处理。** 准备动作 → 保存待审内容 → 暂停 → 有权限的人员确认 → 再校验并执行 → 保存回执。内容、版本或前置条件变化后须重新审批。
- **按风险恢复。** 读操作遇到暂时性故障可有限重试。写操作使用稳定的操作编号，重复批准只允许一次领取。下游结果不明时进入待核对状态，查回执或人工处理，禁止盲目重发。
- **检查点有边界。** JS 的 `interrupt()` 恢复时会重新执行所在节点。即使 `durability: "sync"` 也可能在进程中途崩溃时丢失最近进度。框架无法单独保证外部动作恰好执行一次。任务进度与动作回执要分别记录。
- **升级可回退。** 保存 Agent、流程、提示词与数据结构版本。待审任务绑定原版本，升级前做恢复测试。若无法兼容，保留旧版本处理存量任务或人工迁移。
- **默认最少留存。** 检查点可能包含原始输入、工具结果和模型回复。只传必要字段，敏感材料优先用带权限的引用。配置保存期限、备份、清除和访问审计。

## 3. 货代业务只检验扩展能力

以下是未来独立业务项目的验证用例。底座中不预置运输方式、单证类型、计费公式、承运商接口或行业表结构。

| 使用场景 | 需要的通用能力 | 由货代项目定义 |
| --- | --- | --- |
| 询价与报价 | 结构化抽取、缺项追问、只读查询、规则校验、人工审批 | 海运箱型与计费规则、空运计费重、运价有效期和附加费 |
| 跟单与轨迹 | 事件接入、去重、长任务恢复、通知前确认 | 不同运输方式的轨迹来源、节点映射、异常阈值和接收人 |
| 单证审核 | 文件引用、提取结果校验、差异定位、人工复核 | 海运提单、空运运单、箱单、发票的字段与核对要求 |

## 4. 第一阶段验收标准

先用两个无行业依赖的样例验收。第一个从文本提取结构化信息，第二个读取模拟资料、生成待审草稿并写入测试库。全部离线运行，无需真实客户数据和外部账号。

| 需要验证的问题 | 通过标准 |
| --- | --- |
| 新项目能否快速开始 | 一条命令生成独立工程，离线运行和测试通过。新增第二个任务时底座文件零改动 |
| 能否暂停后继续 | 暂停后停止进程，重启并由有权限人员恢复原任务。拒绝、过期、跨项目审批均不执行 |
| 能否避免重复操作 | 并发批准、重复事件、写入后断连时测试记录最多一条。无可靠回执时保持待核对 |
| 能否控制成本和错误 | 模拟超时、限流、非法结构、工具异常和超预算，均在限定次数内结束并可定位错误 |
| 能否独立交付 | 全新目录可安装、执行测试、构建和启动，不依赖官网代码。锁定版本，附带升级、备份和回滚手册 |

方案 A 的第一阶段以表内标准验收，暂未开展 Mastra 对照实验。真实国内外模型需另外验证工具调用、结构化输出和数据处理位置。暂缓可视化编排器、通用多租户后台、跨进程多 Agent 调度和实际货代业务开发。

## 5. 官方依据

- LangChain 与 LangGraph JS 的[分工](https://docs.langchain.com/oss/javascript/langchain/overview)、[发布政策](https://docs.langchain.com/oss/javascript/release-policy)、[工具审批](https://docs.langchain.com/oss/javascript/langchain/human-in-the-loop)、[中断与恢复](https://docs.langchain.com/oss/javascript/langgraph/interrupts)、[检查点与持久性](https://docs.langchain.com/oss/javascript/langgraph/checkpointers#durability-modes)、[结构化输出](https://docs.langchain.com/oss/javascript/langchain/structured-output)。
- 供应商接入可参考 [ChatOpenAI 自定义端点](https://docs.langchain.com/oss/javascript/integrations/chat/openai)和 [ChatDeepSeek JS 集成](https://docs.langchain.com/oss/javascript/integrations/chat/deepseek)。后者文档标为 beta，具体模型与版本要单独验收。
- Mastra 的[工作流快照](https://mastra.ai/docs/workflows/snapshots)、[恢复运行](https://mastra.ai/reference/workflows/run-methods/restart)、[Durable Agents 状态](https://mastra.ai/docs/harness/durable-agents)、[授权范围](https://github.com/mastra-ai/mastra/blob/main/LICENSE.md)。
- Vercel AI SDK 的[工具审批](https://ai-sdk.dev/docs/agents/tool-approvals)、[WorkflowAgent](https://ai-sdk.dev/docs/agents/workflow-agent)和 [Postgres 自托管](https://workflow-sdk.dev/worlds/postgres-production)。
- OpenAI Agents SDK 的[审批与服务端状态恢复](https://openai.github.io/openai-agents-js/guides/human-in-the-loop/)、[模型提供方](https://openai.github.io/openai-agents-js/guides/models/)及[开源许可](https://github.com/openai/openai-agents-js/blob/main/LICENSE)。
- Google ADK 的 [TS 项目](https://github.com/google/adk-js)、[人工输入工作流示例](https://github.com/google/adk-js/tree/main/samples/workflows/human_input)及[数据库会话实现](https://github.com/google/adk-js/blob/main/core/src/sessions/database_session_service.ts)。
