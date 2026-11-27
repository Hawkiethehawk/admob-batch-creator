import { chromium } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const built = spawnSync(process.execPath, ['scripts/build.mjs'], { stdio: 'inherit' });
if (built.status !== 0) process.exit(built.status || 1);
const script = await readFile('dist/admob-batch-creator.user.js', 'utf8');
const live = await readFile('tests/live_fixture.html', 'utf8');
let factory = live.match(/<script>([\s\S]*?)<\/script>/)[1].trim();
factory = factory.slice('(() => {'.length, factory.lastIndexOf('})();'));
factory = factory.replace("const APP = '2222222222';", '').replace(/const units = \[[\s\S]*?\n  \];/, 'const units = SAVED_UNITS;');
const start = factory.indexOf("  addEventListener('popstate'");
factory = factory.slice(0, start) + factory.slice(factory.indexOf('  const sidebarList', start));
factory = factory.replaceAll('测试应用', 'Fixture App');
const platform = await readFile('tests/fixtures/serial-platform.js', 'utf8');
const html = '<!doctype html><meta charset="utf-8"><style>body{font:14px sans-serif}[hidden]{display:none!important}</style><nav id="sidebar"></nav><main id="app" role="main"></main>' +
  '<script>window.__mountFixture = function(APP,SAVED_UNITS){' + factory + '};</script><script src="/platform.js"></script><script src="/userscript.js"></script>';
const publisher = 'pub-1111111111111111';
const apps = ['2222222222', '3333333333', '4444444444'].map((id, i) => ({ publisherId: publisher, appId: 'ca-app-' + publisher + '~' + id,
  appName: 'Fixture App', storeId: 'com.fixture.app' + i, evidence: [] }));
const floors = ['500', '450', '400', '350', '300', '250', '200', '150', '100', '60'];
const base = { mode: 'manual', execution: 'paged', prefix: '', prefixEnabled: false };
const configs = [
  { ...base, format: 'app-open', partnerBidding: true, rows: ['admob_open', 'admob_open_share'].map(name => ({ name, floor: '' })) },
  { ...base, format: 'interstitial', partnerBidding: false, rows: floors.map(floor => ({ name: 'admob_int_' + floor, floor })) },
  { ...base, format: 'app-open', partnerBidding: false, rows: floors.map(floor => ({ name: 'admob_open_' + floor, floor })) },
];
const presets = configs.map((config, i) => ({ schema: 1, id: randomUUID(), name: ['竞价开屏', '标准插屏', '标准开屏'][i], config, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
const results = { at: new Date().toISOString(), scope: 'Isolated Chromium, production 0.6.0 bundle and AdMobAdapter, real Web Locks and 2500 ms throttle; fake backend only, no live AdMob writes.',
  script: { version: script.match(/@version\s+(\S+)/)?.[1], sha256: createHash('sha256').update(script).digest('hex') }, cases: [] };
const browser = await chromium.launch({ headless: true, ...(process.env.ADMOB_BROWSER_PATH ? { executablePath: process.env.ADMOB_BROWSER_PATH } : {}) });
const contexts = [];
async function setup() {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1200 }, acceptDownloads: true }); contexts.push(context);
  const backend = { requests: [], active: 0, peak: 0 }, errors = [];
  context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    assert.equal(url.origin, 'https://admob.google.com', 'external network forbidden');
    return route.fulfill({ contentType: url.pathname.endsWith('.js') ? 'application/javascript' : 'text/html',
      body: url.pathname === '/userscript.js' ? script : url.pathname === '/platform.js' ? platform : html });
  });
  await context.exposeBinding('__fakeCreate', async (_, input) => {
    assert.ok(apps.some(app => app.appId === input.appId)); assert.ok(input.name);
    assert.equal(input.partnerBidding, input.mode === 'partner-bidding');
    assert.ok(input.mode !== 'manual' || /^\d+(?:\.\d+)?$/.test(input.floor));
    backend.active++; backend.peak = Math.max(backend.peak, backend.active);
    const unit = { ...input, at: Date.now(), unitId: 'ca-app-' + publisher + '/' + String(7000000000 + backend.requests.length) };
    backend.requests.push(unit); if (backend.requests.length % 11 === 0) console.log('Completed submission', backend.requests.length);
    await new Promise(resolve => setTimeout(resolve, 45)); backend.active--; return unit;
  });
  await context.addInitScript(({ apps, presets }) => {
    if (location.origin !== 'https://admob.google.com') return;
    window.__testApps = apps;
    window.GM_getValue = (key, fallback) => { const raw = localStorage.getItem('gm:' + key); return raw === null ? fallback : JSON.parse(raw); };
    window.GM_setValue = (key, value) => localStorage.setItem('gm:' + key, JSON.stringify(value));
    window.GM_listValues = () => Object.keys(localStorage).filter(key => key.startsWith('gm:')).map(key => key.slice(3));
    window.GM_deleteValue = key => localStorage.removeItem('gm:' + key);
    window.GM_setClipboard = text => { window.__copied = text; window.__copyCount = (window.__copyCount || 0) + 1; };
    window.GM_addValueChangeListener = () => 1; window.GM_removeValueChangeListener = () => {};
    window.GM_openInTab = () => { throw new Error('Serial runtime opened a worker tab'); };
    if (!localStorage.getItem('seeded')) { for (const preset of presets) GM_setValue('abc:v1:preset:' + preset.id, preset); localStorage.setItem('seeded', '1'); }
  }, { apps, presets });
  const page = await context.newPage();
  const panel = page.locator('#abc-panel-host');
  const click = action => panel.locator('[data-action="' + action + '"]').click();
  const data = () => page.evaluate(() => Object.fromEntries(Object.keys(localStorage).filter(key => key.startsWith('gm:')).map(key => [key.slice(3), JSON.parse(localStorage[key])])));
  await page.goto('https://admob.google.com/v2/apps/list?pub=' + publisher);
  await page.waitForFunction(() => document.querySelector('#abc-panel-host')?.shadowRoot.querySelector('.app-list')?.querySelectorAll('input').length === 3);
  return { context, page, panel, backend, errors, click, data };
}
async function createGroup(env) {
  for (const preset of presets) { await env.panel.getByLabel('加入预设组的预设', { exact: true }).selectOption(preset.id); await env.click('group-add-preset'); }
  await env.panel.getByLabel('预设组名称', { exact: true }).fill('22条混合组'); await env.click('group-save'); await env.click('group-use');
  assert.equal(await env.panel.getByLabel('执行方式', { exact: true }).count(), 0);
  await env.panel.getByLabel('创建预设', { exact: true }).selectOption(presets[0].id);
  assert.equal(await env.panel.locator('[data-action=preset-delete]').isDisabled(), true);
  return Object.values(await env.data()).find(value => value?.presetIds)?.id;
}
async function waitDone(env, expected, timeout = 200000) {
  await env.page.waitForFunction(() => {
    const keys = GM_listValues().filter(key => key.startsWith('abc:v1:plan:'));
    return keys.length && keys.some(key => ['done', 'paused'].includes(GM_getValue(key)?.phase));
  }, undefined, { timeout });
  const plan = Object.values(await env.data()).find(value => value?.schema === 2);
  assert.equal(plan.phase, 'done', plan.reason);
  assert.equal(env.backend.requests.length, expected);
  assert.deepEqual(env.errors, []); assert.equal(env.context.pages().length, 1);
}
try {
  const env = await setup();
  const replay = process.argv.includes('--history-only');
  let groupId;
  if (replay) {
    const checkpoint = JSON.parse(await readFile('.scratch/serial-browser-checkpoint.json', 'utf8'));
    assert.equal(checkpoint.sha256, results.script.sha256, 'checkpoint must use the same production bundle');
    await env.page.evaluate(checkpoint => {
      for (const key of Object.keys(localStorage)) if (key.startsWith('gm:') || key.startsWith('units:')) localStorage.removeItem(key);
      for (const [key, value] of Object.entries(checkpoint.records)) GM_setValue(key, value);
      for (const unit of checkpoint.requests) { const key = 'units:' + unit.appId, units = JSON.parse(localStorage.getItem(key) || '[]'); units.push(unit); localStorage.setItem(key, JSON.stringify(units)); }
    }, checkpoint);
    env.backend.requests.push(...checkpoint.requests); env.backend.peak = checkpoint.peak;
    groupId = Object.values(checkpoint.records).find(value => value?.schema === 2).presetGroupId;
    await env.page.reload(); await env.panel.waitFor({ state: 'attached' });
  } else {
  groupId = await createGroup(env);
  const checks = env.panel.locator('.app-list input'); await checks.nth(0).check(); await checks.nth(1).check();
  await env.click('start');
  assert.match(await env.panel.locator('dialog').textContent(), /2 个应用 × 每个应用 22 条 = 共 44 条/);
  assert.equal(await env.panel.locator('dialog tbody tr').count(), 22); assert.equal(env.backend.requests.length, 0);
  await env.click('confirm-create'); console.log('Running 2 apps × 22 mixed units with real 2500 ms throttle…');
  await waitDone(env, 44);
  await writeFile('.scratch/serial-browser-checkpoint.json', JSON.stringify({ sha256: results.script.sha256, records: await env.data(), requests: env.backend.requests, peak: env.backend.peak }));
  }
  const records = await env.data(), plan = Object.values(records).find(value => value?.schema === 2), batches = plan.batches.map(ref => records['abc:v1:batch:' + publisher + ':' + ref.appId + ':' + ref.id]);
  assert.equal(plan.presetGroupId, groupId); assert.equal(env.backend.peak, 1);
  assert.ok(batches.every(batch => batch.tasks.length === 22 && batch.tasks.every(task => task.status === 'success' && task.attempts === 1 && task.actual?.verified)));
  const expected = configs.flatMap(config => config.rows.map(row => ({ ...row, format: config.format, partnerBidding: config.partnerBidding })));
  for (let i = 0; i < 44; i++) {
    const actual = env.backend.requests[i], request = expected[i % 22];
    assert.equal(actual.appId, apps[Math.floor(i / 22)].appId); assert.equal(actual.name, request.name); assert.equal(actual.format, request.format);
    assert.equal(actual.partnerBidding, request.partnerBidding); assert.equal(actual.floor, request.floor);
    if (i) assert.ok(actual.clickedAt - env.backend.requests[i - 1].clickedAt >= 2495, 'native submission throttle: ' + (actual.clickedAt - env.backend.requests[i - 1].clickedAt));
  }
  assert.equal(new Set(env.backend.requests.map(unit => unit.unitId)).size, 44);
  results.cases.push({ name: 'all-app pagination, referenced preset group and 44 strictly serial mixed tasks', pass: true, requests: 44, peakSubmissions: env.backend.peak,
    minSubmissionIntervalMs: Math.min(...env.backend.requests.slice(1).map((unit, index) => unit.clickedAt - env.backend.requests[index].clickedAt)), replayedCheckpoint: replay });
  console.log('44/44 tasks succeeded; testing history, whole-scope clipboard and reload…');
  const extraPlanId = randomUUID(), extraBatchId = randomUUID(), legacyId = randomUUID();
  await env.page.evaluate(({ plan, batches, extraPlanId, extraBatchId, legacyId, publisher }) => {
    const pending = structuredClone(batches[1]); pending.id = extraBatchId; pending.planId = extraPlanId;
    pending.tasks = Array.from({ length: 102 }, (_, i) => ({ ...structuredClone(pending.tasks[i % 22]), id: crypto.randomUUID(), name: 'pending_' + i, status: 'stopped', actual: undefined, assignmentId: undefined, workerId: undefined, intentAt: undefined }));
    GM_setValue('abc:v1:batch:' + publisher + ':' + pending.identity.appId + ':' + pending.id, pending);
    GM_setValue('abc:v1:plan:' + publisher + ':' + extraPlanId, { ...plan, id: extraPlanId, batches: [{ appId: pending.identity.appId, id: pending.id }], apps: [pending.identity], createdAt: new Date().toISOString() });
    const legacy = structuredClone(batches[0]); legacy.id = legacyId; delete legacy.planId; delete legacy.presetGroupId; delete legacy.presetGroupName;
    legacy.tasks = [legacy.tasks[2]]; delete legacy.tasks[0].actual.floor; delete legacy.tasks[0].actual.mode; delete legacy.tasks[0].actual.partnerBidding;
    GM_setValue('abc:v1:batch:' + publisher + ':' + legacy.identity.appId + ':' + legacy.id, legacy);
  }, { plan, batches, extraPlanId, extraBatchId, legacyId, publisher });
  await env.page.reload();
  await env.panel.getByLabel('任务历史', { exact: true }).selectOption(['plan:' + plan.id, 'plan:' + extraPlanId, 'batch:' + apps[0].appId + ':' + legacyId]);
  await env.page.waitForFunction(() => document.querySelector('#abc-panel-host').shadowRoot.querySelector('.result-table tbody').rows.length === 100);
  await env.panel.getByRole('button', { name: '下一页结果', exact: true }).click(); assert.equal(await env.panel.locator('.result-table tbody tr').count(), 47);
  await env.panel.getByLabel('按应用筛选结果', { exact: true }).selectOption(apps[0].appId);
  await env.panel.getByLabel('按广告类型筛选结果', { exact: true }).selectOption('interstitial');
  assert.equal(await env.panel.locator('.result-table tbody tr').count(), 11);
  await env.click('copy');
  const clipboard = await env.page.evaluate(() => ({ text: window.__copied, count: window.__copyCount }));
  const lines = clipboard.text.split('\r\n'); assert.equal(clipboard.count, 1); assert.equal(lines.length, 148);
  assert.ok(lines.every(line => line.split('\t').length === 5)); assert.equal(lines.filter(line => line.endsWith('\t')).length, 102);
  assert.equal(lines.filter(line => line.includes('\tbidding\t')).length, 14, 'includes pending bidding rows as well as created rows');
  const headers = await env.panel.locator('.result-table thead').textContent();
  for (const dimension of ['AdMob App ID', '预设组', '广告类型', '是否竞价', '请求底价设置', '实际底价设置']) assert.ok(headers.includes(dimension));
  await env.panel.getByLabel('任务历史', { exact: true }).selectOption('batch:' + apps[0].appId + ':' + legacyId);
  await env.click('history-enrich');
  await env.page.waitForFunction(() => document.querySelector('#abc-panel-host').shadowRoot.querySelector('[role=status]').textContent.includes('历史信息补充结束'));
  const enriched = (await env.data())['abc:v1:batch:' + publisher + ':' + apps[0].appId + ':' + legacyId];
  assert.equal(enriched.tasks[0].actual.floor, '500'); assert.equal(enriched.tasks[0].actual.partnerBidding, false); assert.ok(enriched.tasks[0].historyCheckedAt);
  assert.equal(env.backend.requests.length, 44);
  const downloadPromise = env.page.waitForEvent('download'); await env.click('export-all'); const download = await downloadPromise;
  const csv = await readFile(await download.path(), 'utf8'); assert.ok(csv.includes('请求合作平台出价')); assert.ok(csv.includes('来源预设名称'));
  assert.ok(Object.keys(await env.data()).some(key => key === 'abc:v1:preset-group:' + groupId));
  assert.equal(await env.panel.getByLabel('创建预设', { exact: true }).locator('option').count(), 4);
  results.cases.push({ name: 'multiple history plans/batches, 100-row pagination, all 147 rows copied once despite filters, readonly enrichment and CSV, preset persistence', pass: true, copiedRows: 147, copiedColumns: 5, liveCreates: 0 });
  await env.context.close();

  const recovery = await setup();
  await recovery.panel.getByLabel('创建预设', { exact: true }).selectOption(presets[1].id); await recovery.click('preset-load');
  // Use the existing two-row bidding preset to keep recovery acceptance focused.
  await recovery.panel.getByLabel('创建预设', { exact: true }).selectOption(presets[0].id); await recovery.click('preset-load');
  // Corrupt only the displayed saved format to force a pause with the original ID.
  await recovery.page.evaluate(() => {
    const original = window.__fakeCreate;
    window.__fakeCreate = async input => { const unit = await original(input); return { ...unit, format: 'interstitial' }; };
  });
  await recovery.panel.locator('.app-list input').nth(0).check(); await recovery.click('start'); await recovery.click('confirm-create');
  await recovery.page.waitForFunction(() => GM_listValues().some(key => key.startsWith('abc:v1:plan:') && GM_getValue(key).phase === 'paused'));
  let stored = await recovery.data(); let batch = Object.values(stored).find(value => value?.schema === 1 && value?.tasks);
  assert.equal(batch.tasks[0].status, 'created-unverified'); assert.ok(batch.tasks[0].actual.unitId); const originalId = batch.tasks[0].actual.unitId;
  // The fake platform itself retained incorrect data above; repair its saved display
  // as the real page would when a transient read becomes available, without a create.
  await recovery.page.evaluate(appId => { const key = 'units:' + appId, units = JSON.parse(localStorage[key]); units[0].format = 'app-open'; localStorage[key] = JSON.stringify(units); }, apps[0].appId);
  await recovery.page.reload(); await recovery.click('verify');
  await recovery.page.waitForFunction(() => GM_listValues().some(key => key.startsWith('abc:v1:batch:') && GM_getValue(key).tasks[0].status === 'success'));
  assert.equal(recovery.backend.requests.length, 1); await recovery.click('resume'); await waitDone(recovery, 2);
  batch = Object.values(await recovery.data()).find(value => value?.schema === 1 && value?.tasks);
  assert.equal(batch.tasks[0].actual.unitId, originalId); assert.equal(batch.tasks[0].attempts, 1); assert.ok(batch.tasks.every(task => task.status === 'success'));
  results.cases.push({ name: 'saved ID survives reload, readonly verify and resume finish remaining tasks without re-creation', pass: true, requests: 2 });
} catch (error) {
  results.cases.push({ name: 'failure', pass: false, error: error.stack }); process.exitCode = 1; console.error(error);
} finally {
  for (const context of contexts) await context.close().catch(() => {}); await browser.close();
  await writeFile('tests/serial-browser-results-0.6.0.json', JSON.stringify(results, null, 2) + '\n');
}
console.log(JSON.stringify(results, null, 2));
