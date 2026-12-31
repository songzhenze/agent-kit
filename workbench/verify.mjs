import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

const directory = await mkdtemp(join(tmpdir(), 'kit-browser-'));
const child = spawn(process.execPath, ['server.ts'], {
  env: { ...process.env, STUDIO_DATA: directory, STUDIO_PORT: '0' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const errors = [];
let browser;
try {
  const [line] = await Promise.race([
    once(child.stdout, 'data'), once(child, 'exit').then(() => { throw new Error('启动失败'); }),
  ]);
  const url = String(line).trim();
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const denied = await fetch(url + '/api/clear', { method: 'POST', headers: {
    origin: 'https://example.org', 'content-type': 'application/json',
  }, body: '"delivery"' });
  assert.equal(denied.status, 403);
  await mkdir('../output', { recursive: true });
  browser = await chromium.launch(process.env.CHROME_PATH ?
    { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1360, height: 960 }, locale: 'zh-CN' });
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const see = text => page.getByText(text, { exact: true }).first().waitFor();
  const fit = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const capture = async name => {
    await fit();
    await page.screenshot({ path: '../output/' + name + '.png', fullPage: true });
  };
  await page.goto(url);
  await see('候选重排');
  await capture('studio');
  await page.getByLabel('按状态筛选').selectOption('failed');
  await see('NO_EVIDENCE');
  await click('新建任务');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('dialog').count(), 0);
  await click('记忆管理');
  await page.getByLabel('物流回复格式').selectOption('精简');
  await see('偏好已更新');
  await page.reload();
  await click('记忆管理');
  await page.getByLabel('物流回复格式').waitFor();
  assert.equal(await page.getByLabel('物流回复格式').inputValue(), '精简');
  await click('任务中心');
  await click('新建任务');
  await page.getByLabel('任务类型').selectOption('delivery');
  await click('运行任务');
  await see('estimate');
  await see('A100 · 杭州分拨中心，明天 10:00 前');
  await click('新建任务');
  await page.getByLabel('任务类型').selectOption('dispatch');
  await click('运行任务');
  await see('S100 · 库存 12 件，需求 8 件，今日可揽收，可发货。');
  await see('任务分解');
  await see('结果汇总');
  await page.getByText('1 · 库存核对').click();
  await see('checkStock');
  await page.getByText('2 · 物流核对').click();
  await see('checkCarrier');
  await capture('studio-multi-agent');
  await page.setViewportSize({ width: 390, height: 844 });
  await fit();
  await click('新建任务');
  await page.getByLabel('任务类型').selectOption('dispatch');
  await page.getByLabel('发货订单').selectOption('S300');
  await click('运行任务');
  await see('S300 · 库存 12 件，需求 5 件，客户自提，可自提。');
  await see('1 个子任务');
  assert.equal(await page.getByText('2 · 物流核对').count(), 0);
  await fit();
  await page.setViewportSize({ width: 1360, height: 960 });
  await click('记忆管理');
  await click('清空物流查询摘要');
  await click('确认');
  await see('暂无摘要');
  await page.setViewportSize({ width: 390, height: 844 });
  await click('知识库');
  await click('添加文档');
  await page.getByLabel('标题').fill('图书借阅');
  await page.getByLabel('正文').fill('图书借阅每次最多三本。');
  await click('保存文档');
  await see('文档已入库');
  await page.getByLabel('检索关键词').fill('图书借阅');
  await click('检索');
  await see('图书借阅每次最多三本。');
  await fit();
  await click('任务中心');
  await click('新建任务');
  await page.getByLabel('问题').fill('图书借阅');
  await click('运行任务');
  await see('图书借阅每次最多三本。');
  await capture('studio-mobile');
  await click('知识库');
  await click('删除图书借阅');
  await click('确认');
  await see('文档已删除');
  await click('任务中心');
  await see('来源已更新或删除');
  await click('模型评测');
  await see('66.7%');
  await fit();
  await page.locator('summary').first().click();
  await page.getByText(/tool-5 · INVALID_OUTPUT/).waitFor();
  await page.setViewportSize({ width: 1360, height: 960 });
  await capture('studio-benchmark');
  assert.deepEqual(errors, []);
  console.log('Chrome desktop + mobile viewport OK');
} finally {
  await browser?.close();
  if (child.exitCode == null && !child.signalCode) {
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }
  await rm(directory, { recursive: true });
}
