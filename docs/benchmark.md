# 模型与检索评测

[评测程序](../examples/benchmark.ts)使用相同的虚构材料，通过真实运行时执行任务。[逐条结果](benchmark.local.json)记录模型名、样本 ID、是否匹配、错误码、耗时和 token。报告不保存原始请求、模型正文、密钥或服务地址。

## 2026-12-28 本机实测

Apple M4、16 GB 内存、Node.js 24.13.0、llama.cpp b13743。两个 Qwen2.5 Instruct 模型均使用官方 Q4_K_M GGUF。按下表顺序逐模型串行调用，服务已启动，使用 JSON Schema，单任务超时 30 秒，每次最多生成 256 tokens。

| 模型 | 提取 | 工具 | 引用问答 | 总准确率 | 执行失败 | P50 / P95 | 输入 / 输出 tokens |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Qwen2.5 0.5B | 2/4 | 0/4 | 2/4 | 4/12 · 33.3% | 3 | 123 / 360 ms | 2002 / 279 |
| Qwen2.5 1.5B | 4/4 | 2/4 | 2/4 | 8/12 · 66.7% | 0 | 402 / 780 ms | 2998 / 357 |

这组样本中，1.5B 提取更准，工具题多答对 2 道，但 P95 增加了 420 ms，输入输出合计多用 1074 tokens。0.5B 的 3 个执行失败均为工具题 INVALID_OUTPUT。1.5B 的所有任务都执行成功，仍有 4 个结果不匹配。可优先用 1.5B 继续验证字段提取。两款模型的工具选择和引用问答均需要更大规模的业务验证，写操作继续要求审批。

这是开发用小样本。初测发现重复调用工具和错误拒答，随后为两款模型统一补充了不同于考题的格式示例。表格与 JSON 均为修改后的同一次对照，题目参与了提示词调试。没有独立留出集，也没有做多次重复或控制前缀缓存。P95 在 12 条样本中等于最大耗时。没有调用付费 API，报告费用为 null，未估算本机电费和硬件成本。

## 评分口径

- 提取题要求订单号完整匹配，保留连字符并区分运单号。无订单号应回答未知。
- 工具题要求第一轮选择正确的只读工具，第二轮结束，且答案匹配观测。直接猜出数字不得分。
- 问答题要求答案全文、唯一引文和对应文档 ID 同时正确。并行对照的检索统计独立于生成质量。对 6 份资料的 4 条标题查询，BM25 和 BM25 加本地重排的 Hit@1、Hit@3、MRR@3 均为 1。样本过于简单，尚不能证明重排能提高命中率。检索未使用外部向量服务。
- 准确率分母包括执行失败。耗时为完整的 app.start 调用，包含检索、工具、生成及校验，排除模型加载、建库和额外取证。P50、P95 使用最近秩法。失败和成功均计入延迟。
- 只有已配置费率且每次调用都报告了用量时，才计算总费用。计算方法为输入、输出 token 数分别乘以对应的每百万单价，求和后除以一百万。缓存计价、阶梯费率等按供应商账单另核。若用量不完整，显示已知部分并省略费用。

## 在本机复测

先在根目录安装依赖。执行 `pnpm benchmark` 会启用离线规则，适合检查流程。要使用真实模型，须显式传入 `--live`。以下示例要求本机已安装 [llama.cpp b13743](https://github.com/ggml-org/llama.cpp/releases/tag/b13743)，并准备好对应文件。

| 权重 | 版本 | 本机文件名 |
| --- | --- | --- |
| [Qwen2.5 0.5B](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/tree/9217f5db79a29953eb74d5343926648285ec7e67) | qwen2.5-0.5b-instruct-q4_k_m.gguf | 0.5.gguf |
| [Qwen2.5 1.5B](https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/tree/91cad51170dc346986eccefdc2dd33a9da36ead9) | qwen2.5-1.5b-instruct-q4_k_m.gguf | 1.5.gguf |

在两个独立终端启动模型，直到服务就绪。测试结束后用 Ctrl+C 停止。

```sh
llama-server -m 0.5.gguf --alias qwen2.5-0.5b --host 127.0.0.1 --port 8041 -c 4096 -np 1 --temp 0 --seed 42
llama-server -m 1.5.gguf --alias qwen2.5-1.5b --host 127.0.0.1 --port 8042 -c 4096 -np 1 --temp 0 --seed 42
```

在仓库根目录另开终端。下方占位凭据仅用于无鉴权的本机服务。

```sh
mkdir -p output
export LOCAL_MODEL_KEY=local-only
export BENCH_MODELS='[
  {"model":"qwen2.5-0.5b","apiKeyEnv":"LOCAL_MODEL_KEY","baseURL":"http://127.0.0.1:8041/v1"},
  {"model":"qwen2.5-1.5b","apiKeyEnv":"LOCAL_MODEL_KEY","baseURL":"http://127.0.0.1:8042/v1"}
]'
export BENCH_OUTPUT="$PWD/output/benchmark-$(date +%s).json"
pnpm benchmark --live
```

`BENCH_OUTPUT` 可选，只新建文件。存在执行失败时，程序先写出报告再以非零状态结束。离线基线不全对也会返回非零状态。要在工作台查看指定报告，使用绝对路径启动。默认读取仓库内的本机实测报告。

```sh
pnpm --dir workbench install --frozen-lockfile
STUDIO_REPORT="$BENCH_OUTPUT" pnpm studio
```

## 接入其他模型

`BENCH_MODELS` 支持 1–8 组独立配置。接入 OpenAI 或兼容服务时，应填写实际部署名、服务商文档中的 HTTPS baseURL 和保存密钥的环境变量名。请只用授权的目标地址，外部调用可能计费。默认 `method` 为 `jsonSchema`，也可选 `functionCalling`。先确认目标模型支持嵌套结构化输出与工具分支。本轮未实测线上 GPT、DeepSeek 或通义千问服务。

`pnpm benchmark --live` 会使用[应用预算](operations.md#请求频率与消费保护)，即使 HTTP 服务配置为离线。各候选模型共用独立项目 `benchmark` 的日预算，按 `AGENT_INPUT_PER_MILLION` 和 `AGENT_OUTPUT_PER_MILLION` 统一估算。多种定价时可用同币种的最高输入、输出单价做保护。每个模型的 `pricing` 只用于生成对照报告。任务超限会计为失败，比较模型质量前请检查错误码。普通离线基线不读消费预算。

如需费用对比，为每个模型单独配置 `pricing`。以下费率仅用于演示字段格式。

```json
{"pricing":{"currency":"USD","inputPerMillion":1,"outputPerMillion":2}}
```
