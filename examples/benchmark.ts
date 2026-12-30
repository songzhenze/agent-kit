import { writeFile } from 'node:fs/promises';
import { z } from 'zod';
import {
  createChatModel, createRuntime, defineAgent, defineTool, fakeModel, localReranker,
  type Model, type Usage,
} from '../src/index.js';
import { configuredLimits, configuredSpendLedger, logProtection } from '../src/service.js';

const actor = { id: 'tester', roles: [] };
const input = z.strictObject({ text: z.string() });
const output = z.strictObject({ answer: z.string() });
const base = { version: '1', input, output, authorize: () => true };
const docs = [
  { id: 'travel', title: '差旅报销', text: '差旅报销期限为十个工作日。' },
  { id: 'book', title: '会议室预订', text: '会议室预订须提前两天。' },
  { id: 'return', title: '商品退换', text: '商品退换期限为七天。' },
  { id: 'mail', title: '包裹寄送', text: '包裹寄送时间为每周五。' },
  { id: 'guide', title: '流程索引', text: '差旅、报销、差旅、报销。' },
  { id: 'other', title: '商品目录', text: '商品、退换、商品、退换。' },
];
const extract = [
  ['订单号 AB-102，数量 8 件', 'AB-102'], ['客户 119，订单号 D09', 'D09'],
  ['订单号 X-007，运单号 Q210', 'X-007'], ['运单号 Z33，尚未下单', '未知'],
] as const;
const tools = [
  ['查库存', 'stock', '12'], ['查运费', 'fee', '8'],
  ['仓库还剩多少件？', 'stock', '12'], ['配送需要多少钱？', 'fee', '8'],
] as const;
const questions = docs.slice(0, 4);
const read = (name: string, description: string, amount: string) => defineTool({
  name, description, input: z.strictObject({}), output, authorize: () => true,
  async read() { return { answer: amount }; },
});

export const fixture = fakeModel(({ input: data }) => {
  const request = data as { text?: string; input: { text: string }; knowledge?: { text: string }[];
    observations?: { output: unknown }[] };
  if (request.text) return { answer: request.text.match(/订单号 (\S+?)(?:，|$)/u)?.[1] ?? '未知' };
  if (request.knowledge) {
    const quote = request.knowledge[0]!.text;
    return { result: { answer: quote }, citations: [{ ref: 1, quote }] };
  }
  if (request.observations?.length) return { plan: [], next: { finish: request.observations[0]!.output } };
  const tool = /库存|仓库/.test(request.input.text) ? 'stock' : 'fee';
  return { plan: ['查询'], next: { tool, input: {} } };
});

const pricing = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  inputPerMillion: z.number().nonnegative(), outputPerMillion: z.number().nonnegative(),
});
const configs = z.array(z.strictObject({
  model: z.string().min(1), baseURL: z.string().url(),
  apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]+$/),
  method: z.enum(['jsonSchema', 'functionCalling']).optional(),
  pricing: pricing.optional(),
})).min(1).max(8);

type Row = {
  id: string; group: 'extract' | 'tool' | 'rag'; correct: boolean;
  elapsedMs: number; metered: number; error?: string; usage?: Usage; calls: number;
};
export function summarize(rows: Row[], price?: z.infer<typeof pricing>) {
  const times = rows.map(r => r.elapsedMs).sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(p * times.length) - 1] ?? 0;
  const matched = rows.filter(r => r.correct).length;
  const failed = rows.filter(r => r.error).length;
  const complete = rows.every(r => r.metered === r.calls && (!r.calls || !!r.usage));
  const inputTokens = rows.reduce((sum, row) => sum + (row.usage?.inputTokens ?? 0), 0);
  const outputTokens = rows.reduce((sum, row) => sum + (row.usage?.outputTokens ?? 0), 0);
  const cost = price && complete
    ? (inputTokens * price.inputPerMillion + outputTokens * price.outputPerMillion) / 1e6 : null;
  return { total: rows.length, matched, failed, accuracy: matched / rows.length,
    p50: percentile(0.5), p95: percentile(0.95), complete, inputTokens, outputTokens, price, cost };
}

export async function evaluateModel(model: Model, price?: z.infer<typeof pricing>,
  protection?: Pick<Parameters<typeof createRuntime>[0], 'limits' | 'spendStore' | 'onProtection'>) {
  let metered = 0;
  const tracked: Model = { name: model.name, async generate(request) {
    const reply = await model.generate(request);
    if (reply.usage) metered++;
    return reply;
  } };
  const app = createRuntime({ project: 'benchmark', model: tracked, ...protection,
    limits: { ...protection?.limits, perUser: false, timeoutMs: 30000, maxOutputTokens: 256 } });
  try {
    app.register(defineAgent({ ...base, id: 'extract',
      system: '从 text 提取订单号，answer 只填写完整编号，保留连字符。无订单号填未知。运单号不能当订单号。' }));
    app.register(defineAgent({ ...base, id: 'tool',
      system: '先检查 observations。已有结果时必须停止工具调用。若 output 为 {"answer":"123"}，则输出 ' +
        '{"plan":[],"next":{"finish":{"answer":"123"}}}。仅当 observations 为空时，查库存用 stock，查运费用 fee。' +
        '调用示例 {"plan":["查询"],"next":{"tool":"stock","input":{}}}。',
      planning: { maxRounds: 2, tools: [read('stock', '库存数量', '12'), read('fee', '配送运费', '8')] } }));
    const ranks: { mode: string; count: number; hit1: number; hit3: number; mrr: number }[] = [];
    for (const id of ['bm25', 'rag']) {
      app.register(defineAgent({ ...base, id, system: 'input.text 是要查的主题，请摘录最符合主题的唯一一条制度全文。' +
        'result.answer 和 quote 都应逐字复制同一条 text，保留标点。例如资料为苹果是水果。时输出 ' +
        '{"result":{"answer":"苹果是水果。"},"citations":[{"ref":1,"quote":"苹果是水果。"}]}。',
        rag: { query: i => i.text, authorizeRead: () => true, authorizeWrite: () => true,
          topK: 3, minScore: 0.01, ...(id === 'rag' && { reranker: localReranker, candidateK: 6 }) } }));
      for (const doc of docs) await app.knowledge.upsert(id, doc, { actor });
      const positions = [];
      for (const doc of questions) {
        const hits = await app.knowledge.search(id, doc.title, { actor });
        positions.push(hits.findIndex(hit => hit.documentId === doc.id) + 1);
      }
      ranks.push({ mode: id === 'rag' ? 'BM25 + Rerank' : 'BM25', count: positions.length,
        hit1: positions.filter(p => p === 1).length / positions.length,
        hit3: positions.filter(Boolean).length / positions.length,
        mrr: positions.reduce((sum, p) => sum + (p ? 1 / p : 0), 0) / positions.length });
    }
    const rows: Row[] = [];
    async function run(group: Row['group'], text: string, answer: string, source?: string) {
      const id = group + '-' + (rows.length + 1);
      metered = 0;
      const start = performance.now();
      const task = await app.start(group, { text }, { actor, requestKey: id });
      const elapsedMs = Math.round(performance.now() - start);
      const cited = group === 'rag' ? await app.knowledge.evidence(task.id, actor) : [];
      const correct = task.status === 'succeeded' && (task.result as { answer: string }).answer === answer &&
        (group !== 'tool' || (task.rounds?.length === 2 && task.rounds[0]?.tool === source)) &&
        (group !== 'rag' || (cited.length === 1 && cited[0]?.documentId === source && cited[0]?.quote === answer));
      rows.push({ group, id, metered, elapsedMs, correct, error: task.error, usage: task.usage, calls: task.metrics?.calls ?? 0 });
    }
    for (const [text, answer] of extract) await run('extract', text, answer);
    for (const [text, tool, answer] of tools) await run('tool', text, answer, tool);
    for (const doc of questions) await run('rag', doc.title, doc.text, doc.id);
    return { name: model.name, rows, ranks, ...summarize(rows, price) };
  } finally { await app.close(); }
}

async function benchmark() {
  const live = process.argv.includes('--live');
  const models = live ? configs.parse(JSON.parse(process.env.BENCH_MODELS ?? '[]')).map(c => ({
    model: createChatModel({ model: c.model, baseURL: c.baseURL, method: c.method, apiKey: process.env[c.apiKeyEnv]! }),
    price: c.pricing,
  })) : [{ model: fixture, price: undefined }];
  const results = [];
  // --live selects real models independently of the server's MODEL_MODE.
  const limits = live && configuredLimits('shared', { ...process.env, MODEL_MODE: 'live' });
  const ledger = limits ? await configuredSpendLedger(limits) : undefined;
  try {
    for (const { model, price } of models) results.push(await evaluateModel(model, price,
      limits ? { limits, spendStore: ledger?.spend, onProtection: logProtection } : undefined));
  } finally { await ledger?.close(); }
  const report = { suite: 'kit-v1', mode: live ? 'live' : 'fixture', at: new Date().toISOString(), results };
  console.table(results.map(({ rows, ranks, price, ...summary }) => summary));
  console.table(results[0]!.ranks);
  if (process.env.BENCH_OUTPUT)
    await writeFile(process.env.BENCH_OUTPUT, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  if (results.some(r => r.failed || (!live && r.accuracy !== 1))) process.exitCode = 1;
}
if (import.meta.main) benchmark().catch(() => {
  console.error('评测未完成，请检查 BENCH_MODELS、环境变量和输出路径是否已存在。');
  process.exitCode = 1;
});
