// Optional integration test. No employee profile, external navigation, or saved screenshot.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { readPageFields } from '../dist/examples/page.js';
import { createRuntime, createTextAssistant } from '../dist/src/index.js';
import { loadProfile } from './profiles.mjs';

const { chromium } = createRequire(resolve(process.argv[2] ?? '.', 'package.json'))('playwright-core');
const { agent, offline, names } = createTextAssistant('browser', await loadProfile('--template', 'freight'));
const browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true });
try {
  const page = await browser.newPage({ serviceWorkers: 'block', offline: true });
  await page.setContent(`<main style="width:300px;height:90px">
    <div id="number">DEMO-1024</div><div id="port">洛杉矶</div><div id="eta">2027-01-16</div>
  </main><aside>内部备注</aside>`);
  const panel = page.getByRole('main');
  const record = panel.locator('#number');
  const fields = new Map([['提单号', record], ['目的港', panel.locator('#port')],
    ['预计到港日期', panel.locator('#eta')], ['内部备注', page.locator('aside')] ]);
  const options = { names, fields, record, expectedRecord: 'DEMO-1024', authorized: async () => true };
  const data = await readPageFields(options);
  assert.equal(data.text, '提单号：DEMO-1024\n目的港：洛杉矶\n预计到港日期：2027-01-16');
  const runtime = createRuntime({ project: 'browser', model: offline });
  try {
    runtime.register(agent);
    const task = await runtime.start(agent.id, data, { actor: { id: 'tester', roles: ['run'] }, requestKey: 'read' });
    assert.equal(task.status, 'succeeded');
    assert.equal(agent.output.parse(task.result).fields.at(-1).status, '未提取');
  } finally { await runtime.close(); }
  // Only this synthetic test panel has an approved layout. A real page needs a separate privacy review.
  const png = await panel.screenshot({ type: 'png' });
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [300, 90]);
  await assert.rejects(readPageFields({ ...options, expectedRecord: 'OTHER' }), { code: 'FORBIDDEN' });
  let checks = 0;
  await assert.rejects(readPageFields({ ...options, authorized: async () => ++checks === 1 }), { code: 'FORBIDDEN' });
  await page.setContent('<main><div id="number">DEMO-1024</div><div id="port">洛杉矶</div></main>');
  await assert.rejects(readPageFields(options), { code: 'TOOL_ERROR' });
  console.log('Playwright 读取指定字段、区域截图、订单错配、撤权和页面缺项验证通过。');
} finally { await browser.close(); }
