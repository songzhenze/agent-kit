import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Activity, ArrowUpRight, BookOpen, Box, BrainCircuit, ChartNoAxesColumn, ChevronRight,
  CircleCheck, CircleX, Clock3, Coins, Database, FileText, Layers3, ListChecks, Plus, RefreshCw,
  Search, Server, Trash2, Truck, Users, X, type LucideIcon,
} from 'lucide-react';
import type { Passage, TraceSpan } from '../dist/src/index.js';
import type { State } from './server.ts';
import './style.css';

type Task = State['tasks'][number];
type Modal = { kind: 'run' | 'add' } | { kind: 'clear' | 'remove'; id: string; title: string };
const pages = [
  { label: '任务中心', Icon: ListChecks }, { label: '知识库', Icon: BookOpen },
  { label: '记忆管理', Icon: BrainCircuit }, { label: '模型评测', Icon: ChartNoAxesColumn },
];
const stages: Record<TraceSpan['stage'], string> = {
  retrieve: '知识检索', rerank: '候选重排', recall: '记忆召回', model: '模型生成', plan: '计划校验', tool: '工具查询',
  sources: '来源复核', summarize: '提取摘要', validate: '结果校验', resume: '恢复审批', precondition: '条件复核', execute: '执行操作',
};
const label = (t: Task) => t.agent === 'dispatch' ? '协作发货评估' : t.agent === 'delivery' ? '物流查询' : '知识问答';
const tokens = (t: Task) => (t.usage?.inputTokens ?? 0) + (t.usage?.outputTokens ?? 0);
const percent = (n: number) => Number((100 * n).toFixed(1)) + '%';
const time = (ms: number) => new Date(ms).toLocaleString('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

async function api<T>(path: string, body?: unknown): Promise<T> {
  const reply = await fetch('/api/' + path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await reply.json();
  if (!reply.ok) throw new Error(data.error || '请求失败');
  return data;
}

function Metric({ Icon, title, value }: { Icon: LucideIcon; title: string; value: ReactNode }) {
  return <div className="card metric"><span className="tile"><Icon /></span><div>{title}<b>{value}</b></div></div>;
}
function Badge({ task }: { task: Task }) {
  return <span className={'badge ' + (task.error ? 'bad' : '')}>
    {task.error ? '失败' : task.status === 'succeeded' ? '成功' : '运行中'}</span>;
}

function Steps({ spans }: { spans: TraceSpan[] }) {
  return <ol className="trace">
    {spans.map(span => <li key={span.seq} className={span.error ? 'failed' : ''}>
      {span.error ? <CircleX /> : <CircleCheck />}
      <strong>{stages[span.stage]}</strong>
      {span.tool && <code>{span.tool}</code>}
      {span.count !== undefined && <small>{span.count} {span.phase === 'decompose' ? '个子任务' : '个片段'}</small>}
      {span.attempt && <small>第 {span.attempt} 次</small>}
      {span.error && <code>{span.error}</code>}
      <span>{span.durationMs.toFixed(2)} ms</span>
    </li>)}
  </ol>;
}

function Trace({ spans }: { spans: TraceSpan[] }) {
  if (!spans.some(s => s.phase)) return <Steps spans={spans} />;
  const groups: TraceSpan[][] = [];
  for (const span of spans) {
    const last = groups.at(-1);
    if (last && last[0]!.phase === span.phase && last[0]!.subtask === span.subtask) last.push(span);
    else groups.push([span]);
  }
  return <div className="team">{groups.map(group => {
    const { seq, role, phase, subtask } = group[0]!;
    if (!phase) return <Steps key={seq} spans={group} />;
    const failed = group.some(s => s.error);
    const name = role === 'inventory' ? '库存核对' : role === 'shipping' ? '物流核对' : role;
    const title = phase === 'decompose' ? '任务分解' : phase === 'aggregate' ? '结果汇总' : subtask + ' · ' + name;
    const count = group.find(s => s.stage === 'plan')?.count;
    return <details key={seq} open={failed}>
      <summary className={failed ? 'failed' : ''}>
        <strong>{title}</strong>
        <small>{count ? count + ' 个子任务' : role || '协调者'}</small>
        <span>{group.filter(s => s.stage === 'model').length} 次生成</span>
      </summary>
      <Steps spans={group} />
    </details>;
  })}</div>;
}

function Detail({ task }: { task: Task }) {
  return <article className="card detail">
    <div className="line"><h2>{task.source || label(task)}</h2><Badge task={task} /></div>
    <div className="meta">任务 ID <code>{task.id}</code></div>
    <div className={'reply ' + (task.error ? 'bad' : '')}>
      <strong>{task.error ? '失败原因' : '执行结果'}</strong>
      <p>{task.error === 'NO_EVIDENCE' ? '未找到可引用的资料，已停止生成。' : task.answer || task.error}</p>
      {task.source && <small><FileText /> {task.source}</small>}
      {task.error && <code>{task.error}</code>}
    </div>
    <div className="line"><h3><Activity /> 执行链路</h3><small>{task.metrics?.calls} 次生成 · {tokens(task)} tokens</small></div>
    <Trace key={task.id} spans={task.trace ?? []} />
  </article>;
}

function Tasks({ tasks, selected, select }: { tasks: Task[]; selected: string; select(id: string): void }) {
  const [filter, setFilter] = useState('');
  const [term, setTerm] = useState('');
  const rows = tasks.filter(t => (!filter || t.status === filter) &&
    [label(t), t.id, t.source, t.answer, t.error].join(' ').toLowerCase().includes(term.toLowerCase()));
  const active = rows.find(t => t.id === selected) ?? rows[0];
  const detail = useRef<HTMLDivElement>(null);
  const total = tasks.length;
  return <>
    <section className="metrics" aria-label="最近 100 条任务统计">
      <Metric title="近 100 条任务" value={total} Icon={Layers3} />
      <Metric title="成功率" value={total ? percent(tasks.filter(t => t.status === 'succeeded').length / total) : '—'} Icon={CircleCheck} />
      <Metric title="平均耗时" value={total ? (tasks.reduce((a, t) => a + (t.metrics?.elapsedMs ?? 0), 0) / total).toFixed(1) + ' ms' : '—'} Icon={Clock3} />
      <Metric title="预估 tokens" value={tasks.reduce((a, t) => a + tokens(t), 0).toLocaleString()} Icon={Coins} />
    </section>
    <div className="split">
      <section className="card list">
        <div className="line"><h2>运行记录</h2>
          <select aria-label="按状态筛选" value={filter} onChange={e => setFilter(e.target.value)}>
            <option value="">全部状态</option><option value="succeeded">成功</option><option value="failed">失败</option>
          </select>
        </div>
        <label className="search"><Search /><input type="search" aria-label="搜索任务" placeholder="搜索任务、结果或 ID"
          value={term} onChange={e => setTerm(e.target.value)} /></label>
        <div className="rows">
          {rows.map(task => <button key={task.id} aria-pressed={active === task} onClick={() => {
            select(task.id);
            if (matchMedia('(max-width: 840px)').matches) detail.current?.scrollIntoView();
          }}>
            <span className={'tile ' + task.agent}>{task.agent === 'dispatch' ? <Users /> : task.agent === 'delivery' ? <Truck /> : <BookOpen />}</span>
            <span className="summary"><strong>{task.source || label(task) + (task.answer ? ' · ' + task.answer.slice(0, 4) : '')}</strong>
              <small>{time(task.createdAt)} · {task.metrics?.elapsedMs} ms</small></span>
            <Badge task={task} /><ChevronRight />
          </button>)}
          {!rows.length && <p className="empty">没有符合条件的任务</p>}
        </div>
      </section>
      <div ref={detail}>{active ? <Detail task={active} /> : <div className="card empty">请选择一条运行记录</div>}</div>
    </div>
  </>;
}

function Evaluation({ report }: Pick<State, 'report'>) {
  return <>
    <section className="card block">
      <div className="line"><h2>{report.bundled ? '本机推理实测' : report.mode === 'fixture' ? '离线模拟评测' : '真实模型评测'}</h2><small>{report.suite} · {new Date(report.at).toLocaleDateString('zh-CN')}</small></div>
      <p>{report.bundled && 'Apple M4 · llama.cpp · Q4_K_M。'}每款模型使用相同的 12 个虚构样本。耗时包含工具调用与校验。</p>
      <div className="table" tabIndex={0} role="region" aria-label="模型对比，可横向滚动"><table>
        <thead><tr>{['模型', '准确率', '执行失败', 'P50', 'P95', '输入 / 输出 tokens', '估算费用'].map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
        <tbody>{report.results.map((r, i) => <tr key={i}><th scope="row">{r.name}</th>
          <td>{percent(r.accuracy)}</td><td>{r.failed}/{r.total}</td><td>{r.p50} ms</td><td>{r.p95} ms</td>
          <td>{r.inputTokens} / {r.outputTokens}{!r.complete && '（部分）'}</td>
          <td>{r.cost == null ? report.bundled ? '未计费' : '未估算' : r.cost + ' ' + r.price?.currency}</td></tr>)}</tbody>
      </table></div>
      <small>{report.bundled ? '本机运行没有 API 账单，未折算硬件和电费。' : '缺少用量或单价时不估算费用。'}小样本的 P95 是本次最大值。</small>
    </section>
    <div className="pair">{report.results.map((r, i) => <section className="card block" key={i}>
      <div className="line"><h2>{r.name}</h2><b>{r.matched} / {r.total} 正确</b></div>
      {(['extract', 'tool', 'rag'] as const).map((group, i) => {
        const rows = r.rows.filter(row => row.group === group);
        const count = rows.filter(row => row.correct).length;
        return <div className="bar" key={group}>{['字段提取', '工具选择', '引用问答'][i]}
          <progress aria-label={group} max={rows.length} value={count} />{count}/{rows.length}</div>;
      })}
      <details><summary>查看未通过样本（{r.total - r.matched}）</summary>
        {r.rows.filter(row => !row.correct).map(row => <p key={row.id}>{row.id} · {row.error ?? '答案不匹配'} · {row.elapsedMs} ms</p>)}
      </details>
    </section>)}</div>
    <section className="card block"><h2>检索质量</h2>
      {report.results[0]?.ranks.map(r => <p key={r.mode}><strong>{r.mode}</strong>　Hit@1 {percent(r.hit1)}　Hit@3 {percent(r.hit3)}　MRR@3 {r.mrr}</p>)}
      <small>4 条标题查询。小样本仅用于验证检索流程。</small>
    </section>
  </>;
}

function Dialog({ modal, close, submit, busy, error }: {
  modal: Modal; close(): void; submit(event: FormEvent<HTMLFormElement>): void; busy: boolean; error: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState('handbook');
  useEffect(() => { ref.current?.showModal(); }, []);
  const title = { add: '添加文档', run: '新建任务', remove: '删除文档', clear: '清空会话摘要' }[modal.kind];
  const confirm = modal.kind === 'remove' || modal.kind === 'clear';
  return <dialog aria-labelledby="dialogTitle" ref={ref} onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
    <form onSubmit={submit}>
      <div className="line"><h2 id="dialogTitle">{title}</h2>
        <button aria-label="关闭" type="button" disabled={busy} onClick={close}><X /></button></div>
      {modal.kind === 'run' && <>
        <label>任务类型<select value={mode} name="agent" onChange={e => setMode(e.target.value)}>
          <option value="handbook">知识问答</option><option value="delivery">物流查询</option>
          <option value="dispatch">协作发货评估</option>
        </select></label>
        {mode === 'handbook' ? <label>问题<input required name="text" maxLength={256} defaultValue="差旅报销需要什么材料？" /></label>
          : mode === 'dispatch' ? <label>发货订单<select name="text">
            <option value="S100">S100 · 配送 8 件</option><option value="S200">S200 · 配送 6 件</option>
            <option value="S300">S300 · 自提 5 件</option>
          </select></label>
          : <label>示例订单<select name="text">{['A100', 'B200', 'A100 仅查位置', 'B200 仅查位置'].map(i => <option key={i}>{i}</option>)}</select></label>}
        <small>离线演示使用本地知识库和虚构订单。执行结果与摘要将保存在本机。</small>
      </>}
      {modal.kind === 'add' && <>
        <label>标题<input name="title" required maxLength={160} /></label>
        <label>正文<textarea rows={6} name="text" required maxLength={12000} /></label>
      </>}
      {confirm && <p>确定要{title}「{modal.title}」吗？操作无法撤销，已有任务结果仍将保留。</p>}
      {error && <p role="alert">{error}</p>}
      <footer><button type="button" onClick={close} disabled={busy}>取消</button>
        <button className={confirm ? 'danger' : 'primary'} disabled={busy}>{confirm ? '确认' : modal.kind === 'run' ? '运行任务' : '保存文档'}</button></footer>
    </form>
  </dialog>;
}

function App() {
  const [data, setData] = useState<State>();
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState('');
  const [modal, setModal] = useState<Modal>();
  const [hits, setHits] = useState<Passage[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  async function update(action?: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('');
    try {
      if (action) await action();
      setData(await api<State>('state'));
    } catch (e) { setError('操作失败，请检查输入和工作台服务。' + (e instanceof Error ? e.message : '')); }
    finally { setBusy(false); }
  }
  useEffect(() => { void update(); }, []);
  function open(value?: Modal) { setModal(value); setError(''); }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.currentTarget));
    if (!modal) return;
    void update(async () => {
      switch (modal.kind) {
        case 'run': setSelected(await api<string>('run', form)); setPage(0); break;
        case 'add': await api('save', form); setHits(undefined); setNotice('文档已入库'); break;
        case 'remove': await api('remove', { id: modal.id }); setHits(undefined); setNotice('文档已删除'); break;
        case 'clear': await api('clear', modal.id); setNotice('会话摘要已清空'); break;
      }
      open();
    });
  }
  return <div className="layout">
    <aside>
      <div className="brand"><Box />初构 <span>Agent Kit</span><small>离线演示</small></div>
      <nav aria-label="工作台">{pages.map(({ label, Icon }, i) =>
        <button key={label} aria-current={i === page ? 'page' : undefined} onClick={() => {
          setPage(i); setHits(undefined); setNotice(''); setError('');
        }}><Icon />{label}</button>)}</nav>
      <div className="local"><Server /><div>本地工作区<small>SQLite · 离线演示</small></div></div>
    </aside>
    <main>
      <header><div><small>工作台 <ChevronRight /> {pages[page]!.label}</small>
        <h1>{pages[page]!.label}</h1></div>
        <div className="buttons">
          <button aria-label="刷新" disabled={busy} onClick={() => void update(async () => {
            setHits(undefined); setNotice('已刷新');
          })}><RefreshCw /></button>
          {page < 2 && <button className="primary" disabled={!data || busy} onClick={() => open({ kind: page === 0 ? 'run' : 'add' })}>
            <Plus />{page === 0 ? '新建任务' : '添加文档'}</button>}
        </div>
      </header>
      {error && !modal && <p role="alert">{error}</p>}
      <div role="status">{busy ? '加载中…' : notice}</div>
      {data && page === 0 && <Tasks key={data.tasks[0]?.id} tasks={data.tasks} selected={selected} select={setSelected} />}
      {data && page === 1 && <>
        <section className="card block">
          <h2><Search /> 检索测试</h2>
          <form className="line query" onSubmit={e => {
            e.preventDefault();
            const form = Object.fromEntries(new FormData(e.currentTarget));
            void update(async () => { setHits(await api<Passage[]>('search', form)); });
          }}>
            <input name="text" aria-label="检索关键词" required maxLength={256} placeholder="输入关键词，例如差旅报销" />
            <button className="primary" disabled={busy}>检索 <ArrowUpRight /></button>
          </form>
          <small>BM25 召回最多 8 个片段，本地重排后展示前 2 个。</small>
          {!hits?.length && hits && <p>没有命中资料</p>}
          {hits?.map(h => <article className="hit" key={h.revision + h.chunk}><strong>{h.title}</strong>
            <small> 第 {h.chunk} 段 · 重排分数 {h.score.toFixed(3)}</small><p>{h.text}</p></article>)}
        </section>
        <section className="card block"><h2><Database /> 文档 · {data.documents.length}</h2>
          {data.documents.map(d => <div className="line item" key={d.documentId}><FileText />
            <strong>{d.title}</strong><small>{d.chunks} 个片段</small>
            <button aria-label={'删除' + d.title} onClick={() => open({ kind: 'remove', id: d.documentId, title: d.title })}><Trash2 /></button>
          </div>)}
        </section>
      </>}
      {data && page === 2 && <>
        <section className="card block">
          <h2>长期偏好</h2>
          <p>偏好保留 30 天，适用于下一次物流查询。选择默认可删除已保存的偏好。</p>
          <label>物流回复格式　<select value={data.delivery.facts[0]?.value ?? '默认'} disabled={busy} onChange={e => {
            const value = e.target.value;
            void update(async () => { await api('format', value); setNotice('偏好已更新'); });
          }}><option>默认</option><option>精简</option><option>完整</option></select></label>
        </section>
        {(['delivery', 'handbook'] as const).map((id, i) => {
          const title = i ? '知识问答' : '物流查询';
          return <section className="card block" key={id}>
            <div className="line"><h2>{title} · 会话摘要</h2>
              <button disabled={!data[id].history.length} onClick={() => open({ kind: 'clear', id, title })}>清空{title}摘要</button></div>
            <small>保留 30 分钟，最多显示最近 6 条。{i === 1 && '来源失效后不再召回。'}</small>
            {data[id].history.map((h, n) => <p className="hit" key={n}>{h}</p>)}
            {!data[id].history.length && <p>暂无摘要</p>}
          </section>;
        })}
      </>}
      {data && page === 3 && <Evaluation report={data.report} />}
    </main>
    {modal && <Dialog modal={modal} close={() => open()} submit={submit} busy={busy} error={error} />}
  </div>;
}
createRoot(document.getElementById('root')!).render(<App />);
