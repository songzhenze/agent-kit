import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';
import {
  createRuntime, defineAgent, defineTool, fakeModel, KitError, localReranker, sqliteStore,
  type MemoryContext, type Observation,
} from '../dist/src/index.js';
import { summarize } from '../dist/examples/benchmark.js';
import { dispatch, dispatchReply, dispatchSummary, orders } from '../dist/examples/dispatch.js';

const port = Number(process.env.STUDIO_PORT ?? 4410);
const host = '127.0.0.1';
const project = 'studio';
const actor = { id: 'local', roles: ['editor', 'dispatch'] };
const storage = sqliteStore(join(process.env.STUDIO_DATA ?? '../data', 'studio'));
const access = { actor, sessionId: 'playground' };
const allowed = (who: { id: string }) => who.id === actor.id;
const fields = z.strictObject({ text: z.string().trim().min(1).max(256) });
const order = z.strictObject({ order: z.enum(['A100', 'B200']) });
const answer = z.strictObject({ answer: z.string().min(1) });
const routes = { A100: '杭州分拨中心', B200: '上海转运站' };
const eta = { A100: '明天 10:00 前', B200: '后天 16:00 前' };
const lookup = (name: string, description: string, values: typeof eta) => defineTool({
  name, description, input: order, output: z.string(), authorize: allowed,
  async read(input) { return values[input.order]; },
});

// Only the model and sample orders are fixtures. The runtime dispatches tools and stores traces.
const model = fakeModel(request => {
  if (request.collaboration) return dispatchReply(request);
  const { input } = request;
  const data = input as { input: { text: string }; observations?: Observation[];
    memory: MemoryContext; knowledge?: { ref: number; text: string }[] };
  if (data.knowledge) {
    const { ref, text } = data.knowledge[0]!;
    return { result: { answer: text }, citations: [{ ref, quote: text }] };
  }
  const id = data.input.text.includes('B200') ? 'B200' : 'A100';
  const terse = data.memory.facts.some(f => f.key === 'format' && f.value === '精简');
  const steps = data.input.text.includes('仅查位置') ? ['locate'] : ['locate', 'estimate'];
  const seen = data.observations!;
  if (steps.length > seen.length)
    return { plan: steps.slice(seen.length), next: { tool: steps[seen.length], input: { order: id } } };
  const messages = seen.map((o, i) => (terse ? '' : i ? '预计送达 ' : '当前位于 ') + String(o.output));
  return { plan: [], next: { finish: { answer: id + ' · ' + messages.join('，') } } };
});
const app = createRuntime({ project, storage, model, limits: { perUser: false, maxSteps: 8 } });
app.register(dispatch);
const base = { version: '1', input: fields, output: answer, authorize: allowed,
  memory: {
    keys: ['format'], autoSummary: { select: (_: z.infer<typeof fields>, out: z.infer<typeof answer>) => out.answer, maxBytes: 256 },
    retrieval: { query: (input: z.infer<typeof fields>) => input.text, topK: 5 },
  } };
app.register(defineAgent({ ...base, id: 'handbook', system: '逐字摘录最相关的资料。',
  rag: { query: i => i.text, authorizeRead: allowed, authorizeWrite: who => who.roles.includes('editor'),
    topK: 2, candidateK: 8, reranker: localReranker, chunkSize: 256 },
  validate: (result, _i, _r, _o, evidence) => result.answer === evidence[0]?.quote,
}));
app.register(defineAgent({ ...base, id: 'delivery', system: '使用工具查询订单位置和预计送达时间。',
  planning: { tools: [lookup('locate', '查询当前位置', routes), lookup('estimate', '查询预计送达时间', eta)] },
}));

const runInput = z.discriminatedUnion('agent', [
  z.strictObject({ agent: z.literal('handbook'), text: fields.shape.text }),
  z.strictObject({ agent: z.literal('delivery'), text: z.enum(['A100', 'B200', 'A100 仅查位置', 'B200 仅查位置']) }),
  z.strictObject({ agent: z.literal('dispatch'), text: z.enum(['S100', 'S200', 'S300']) }),
]);
async function run(value: unknown) {
  const { agent, text } = runInput.parse(value);
  const input = agent === 'dispatch' ? orders[text] : { text };
  return (await app.start(agent, input, { ...access, requestKey: randomUUID() })).id;
}
// Only expose the benchmark schema. In particular, never forward provider configuration.
const count = z.int().nonnegative();
const fraction = z.number().min(0).max(1);
const file = process.env.STUDIO_REPORT;
const parsed = z.object({
  mode: z.enum(['live', 'fixture']), at: z.iso.datetime(), suite: z.literal('kit-v1'),
  results: z.array(z.object({
    name: z.string().min(1).max(160),
    price: z.object({ currency: z.string().regex(/^[A-Z]{3}$/),
      inputPerMillion: z.number().nonnegative(), outputPerMillion: z.number().nonnegative() }).optional(),
    rows: z.array(z.object({
      group: z.enum(['extract', 'tool', 'rag']), id: z.string().regex(/^(extract|tool|rag)-[0-9]+$/),
      elapsedMs: count, correct: z.boolean(), metered: count, calls: count,
      usage: z.object({ inputTokens: count, outputTokens: count }).optional(),
      error: z.string().regex(/^[A-Z_]{1,48}$/).optional(),
    })).length(12),
    ranks: z.array(z.object({
      mode: z.string().max(64), count, hit1: fraction, hit3: fraction, mrr: fraction,
    })).length(2),
  })).min(1).max(8),
}).parse(JSON.parse(await readFile(file || new URL('../docs/benchmark.local.json', import.meta.url), 'utf8')));
const report = { ...parsed, bundled: !file,
  results: parsed.results.map(r => ({ ...r, ...summarize(r.rows, r.price) })) };
if (!(await storage.ledger.list(project)).length) {
  for (const [id, title, text] of [
    ['travel', '差旅报销制度', '差旅报销请在返程后 10 个工作日内提交，附行程单和发票。'],
    ['parcel', '快递寄送指南', '办公快递寄送请在每周五 15:00 前将包裹交给前台。'],
    ['room', '会议室预订规则', '会议室预订须提前一个工作日，取消预订请在会议开始前办理。'],
    ['device', '设备领用流程', '设备领用需要填写申请表，由部门负责人审批后到服务台领取。'],
  ] as const) await app.knowledge.upsert('handbook', { id, title, text }, access);
  for (const text of ['差旅报销', 'B200 仅查位置', '停车场收费', '设备领用', 'A100', '会议室预订'])
    await run({ agent: text.includes('00') ? 'delivery' : 'handbook', text });
}

async function state() {
  const tasks = [];
  for (const row of await storage.ledger.list(project)) {
    const task = await app.get(row.id, actor);
    const { id, agent, status, createdAt, trace, metrics, usage, error, result } = task;
    let source = '';
    if (task.citations?.length) {
      try { source = (await app.knowledge.evidence(id, actor))[0]!.title; }
      catch (e) {
        if (!(e instanceof KitError && e.code === 'VERSION_CHANGED')) throw e;
        source = '来源已更新或删除';
      }
    }
    tasks.push({ id, agent, status, createdAt, trace, metrics, usage, error, source,
      answer: !result ? '' : agent === 'dispatch' ? dispatchSummary(result) : answer.parse(result).answer });
  }
  return { tasks, documents: await app.knowledge.list('handbook', access),
    delivery: await app.recall('delivery', access), handbook: await app.recall('handbook', access), report };
}
export type State = Awaited<ReturnType<typeof state>>;

async function handle(path: string, req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > 65536) throw new KitError('INVALID_INPUT');
    chunks.push(chunk);
  }
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString());
  switch (path) {
    case '/api/run': return run(body);
    case '/api/search': return app.knowledge.search('handbook', fields.parse(body).text, access);
    case '/api/save': {
      const { title, text } = z.strictObject({ title: z.string(), text: z.string() }).parse(body);
      return app.knowledge.upsert('handbook', { id: randomUUID(), title, text }, access);
    }
    case '/api/remove':
      return app.knowledge.remove('handbook', z.strictObject({ id: z.string() }).parse(body).id, access);
    case '/api/format': {
      const value = z.enum(['精简', '完整', '默认']).parse(body);
      if (value === '默认') await app.forget('delivery', { actor, key: 'format' });
      else await app.remember('delivery', { actor, key: 'format', value });
      return true;
    }
    case '/api/clear':
      await app.forget(z.enum(['delivery', 'handbook']).parse(body), access);
      return true;
    default: throw new KitError('NOT_FOUND');
  }
}

const files = new Map<string, [string, string]>([['/', ['index.html', 'text/html']],
  ['/mark.svg', ['mark.svg', 'image/svg+xml']], ['/main.css', ['dist/main.css', 'text/css']], ['/main.js', ['dist/main.js', 'text/javascript']]]);
const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const address = server.address();
  const expected = host + ':' + (typeof address === 'object' && address?.port);
  if (req.headers.host !== expected || (req.headers.origin && req.headers.origin !== 'http://' + expected) ||
    (req.method !== 'GET' && (req.method !== 'POST' || req.headers.origin !== 'http://' + expected ||
      req.headers['content-type'] !== 'application/json'))) {
    res.writeHead(403).end();
    return;
  }
  const path = req.url ?? '';
  try {
    if (req.method === 'GET' && path !== '/api/state') {
      const asset = files.get(path);
      if (!asset) { res.writeHead(404).end(); return; }
      const file = await readFile(new URL(asset[0], import.meta.url));
      res.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8' }).end(file);
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.method === 'GET' ? await state() : await handle(path, req)));
  } catch (e) {
    const error = e instanceof KitError ? e.code : e instanceof z.ZodError || e instanceof SyntaxError
      ? 'INVALID_INPUT' : 'INTERNAL_ERROR';
    res.writeHead(error === 'INTERNAL_ERROR' ? 500 : 400).end(JSON.stringify({ error }));
  }
});
server.listen(port, host, () => {
  const address = server.address();
  if (typeof address === 'object' && address) console.log('http://' + host + ':' + address.port);
});
for (const key of ['SIGINT', 'SIGTERM']) process.once(key, () => server.close(() => void app.close()));
