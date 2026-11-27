import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

const script = await readFile(new URL('../dist/admob-batch-creator.user.js', import.meta.url), 'utf8');
const fixture = await readFile(new URL('./live_fixture.html', import.meta.url), 'utf8');
const report = { at: new Date().toISOString(), scope: 'Isolated Chromium with production userscript and persistent simulated GM storage; all AdMob network requests intercepted; no real ad-unit creation.',
  version: script.match(/@version\s+(\S+)/)[1], sha256: createHash('sha256').update(script).digest('hex'), checks: [] };
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext();
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'https://admob.google.com') return route.abort();
    const other = url.pathname.includes('3333333333');
    await route.fulfill({ contentType: 'text/html; charset=utf-8', body: other ? fixture.replaceAll('2222222222', '3333333333').replaceAll('测试应用', '另一个应用') : fixture });
  });
  await context.addInitScript(() => {
    window.GM_getValue = (key, fallback) => { const value = localStorage.getItem('gm:' + key); return value === null ? fallback : JSON.parse(value); };
    window.GM_setValue = (key, value) => localStorage.setItem('gm:' + key, JSON.stringify(value));
    window.GM_deleteValue = key => localStorage.removeItem('gm:' + key);
    window.GM_listValues = () => Object.keys(localStorage).filter(key => key.startsWith('gm:')).map(key => key.slice(3));
    window.GM_getTab = callback => callback({}); window.GM_saveTab = () => {};
    window.GM_addValueChangeListener = () => 1; window.GM_removeValueChangeListener = () => {};
    window.GM_openInTab = () => { throw new Error('Calling a preset must not open execution pages'); };
  });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const boot = async id => {
    await page.goto('https://admob.google.com/v2/apps/' + id + '/adunits/list');
    await page.addScriptTag({ content: script });
    await page.getByText('账号与应用已识别', { exact: false }).waitFor();
  };
  await boot('2222222222');
  const panel = page.locator('#abc-panel-host');
  for (const [index, name, floor] of [[1, 'Manual  A', '60.00'], [2, 'Manual B', '100']]) {
    await panel.getByRole('button', { name: '增加一行', exact: true }).click();
    await panel.getByLabel('第 ' + index + ' 行广告位名称', { exact: true }).fill(name);
    await panel.getByLabel('第 ' + index + ' 行底价 USD', { exact: true }).fill(floor);
  }
  await panel.getByLabel('广告格式', { exact: true }).selectOption('native');
  await panel.getByLabel('执行方式', { exact: true }).selectOption('single');
  await panel.getByLabel('名称前缀', { exact: true }).fill('unit_');
  await panel.getByRole('switch', { name: '批量应用前缀', exact: true }).check();
  await panel.getByLabel('预设名称', { exact: true }).fill('Saved standard');
  await panel.getByRole('button', { name: '保存为新预设', exact: true }).click();
  await panel.getByRole('status').filter({ hasText: '已保存预设' }).waitFor();
  const presetId = await panel.getByLabel('创建预设', { exact: true }).inputValue();
  assert.ok(presetId); report.checks.push('named preset saved');
  await boot('3333333333');
  await panel.getByLabel('创建预设', { exact: true }).selectOption(presetId);
  await panel.getByRole('button', { name: '调用预设', exact: true }).click();
  assert.equal(await panel.getByLabel('广告格式', { exact: true }).inputValue(), 'native');
  assert.equal(await panel.getByLabel('执行方式', { exact: true }).inputValue(), 'single');
  assert.equal(await panel.getByLabel('名称前缀', { exact: true }).inputValue(), 'unit_');
  assert.equal(await panel.getByLabel('第 1 行广告位名称', { exact: true }).inputValue(), 'unit_60');
  assert.equal(await panel.getByLabel('第 2 行广告位名称', { exact: true }).inputValue(), 'unit_100');
  report.checks.push('preset survived navigation and restored all settings on another app');
  await panel.getByRole('button', { name: '开始创建', exact: true }).click();
  const preview = panel.getByRole('dialog', { name: '创建预览' }); await preview.waitFor();
  assert.ok((await preview.innerText()).includes('另一个应用'));
  assert.ok((await preview.innerText()).includes('~3333333333'));
  assert.equal(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('gm:abc:v1:batch:')).length), 0);
  await preview.getByRole('button', { name: '取消', exact: true }).click();
  report.checks.push('calling a preset creates no batch and preview binds to the current app');
  await panel.getByRole('switch', { name: '批量应用前缀', exact: true }).uncheck();
  assert.equal(await panel.getByLabel('第 1 行广告位名称', { exact: true }).inputValue(), 'Manual  A');
  report.checks.push('hidden manual names survived persistence and generated naming');
  await panel.getByLabel('第 1 行底价 USD', { exact: true }).fill('150');
  await panel.getByRole('button', { name: '覆盖所选', exact: true }).click();
  await panel.getByRole('status').filter({ hasText: '已保存预设' }).waitFor();
  await boot('3333333333');
  await panel.getByLabel('创建预设', { exact: true }).selectOption(presetId);
  await panel.getByRole('button', { name: '调用预设', exact: true }).click();
  assert.equal(await panel.getByLabel('第 1 行底价 USD', { exact: true }).inputValue(), '150');
  await panel.getByRole('button', { name: '删除预设', exact: true }).click();
  await panel.getByRole('status').filter({ hasText: '已删除预设' }).waitFor();
  assert.equal(await panel.getByLabel('创建预设', { exact: true }).locator('option').count(), 1);
  report.checks.push('overwrite persisted and deletion removed only the selected preset');
  assert.equal(await page.evaluate(() => window.fixture.state.clicks.length), 0);
  assert.deepEqual(errors, []);
  await context.close();
} finally {
  await browser.close();
  await writeFile(new URL('../docs/presets-browser-' + report.version + '.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
}
console.log('PASS persistent presets, cross-app preview, hidden names, overwrite and delete');
