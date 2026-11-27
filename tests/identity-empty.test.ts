import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { AdMobAdapter } from '../src/adapter.ts';

const html = readFileSync(new URL('./live_fixture.html', import.meta.url), 'utf8');
const listPath = '/v2/apps/2222222222/adunits/list';
const settingsPath = '/v2/apps/2222222222/settings';
const appId = 'ca-app-pub-1111111111111111~2222222222';
const identityKey = 'abc:live-identity:2222222222';

function emptyApp(url = 'https://admob.google.com' + listPath) {
  const dom = new JSDOM(html, { url, runScripts: 'dangerously', pretendToBeVisual: true });
  const view = dom.window;
  const doc = view.document;
  const fixture = (view as unknown as { fixture: {
    units: unknown[]; renderList(): void; state: { clicks: unknown[] };
  } }).fixture;
  fixture.units.length = 0;
  fixture.renderList();
  const visits: string[] = [];
  let renderSettings = () => {
    doc.querySelector('#app')!.innerHTML = '<h1>应用设置</h1><div>应用 ID</div><span class="copy-chip-text">' + appId + '</span>';
  };
  view.addEventListener('popstate', () => {
    visits.push(view.location.pathname);
    if (view.location.pathname === settingsPath) renderSettings();
  });
  const adapter = new AdMobAdapter(doc, 100);
  return { dom, view, doc, fixture, visits, adapter, settings: (render: () => void) => { renderSettings = render; } };
}

test('a fresh empty app reads its explicit settings ID and returns to the original list', async t => {
  const env = emptyApp('https://admob.google.com' + listPath + '?authuser=1#units');
  t.after(() => env.view.close());
  env.view.history.replaceState({ retained: true }, '', env.view.location.href);
  env.view.addEventListener('popstate', () => {
    if (env.view.location.pathname === settingsPath) env.view.history.replaceState({ settings: true }, '', env.view.location.href);
  });
  const original = env.view.location.href;
  const result = await env.adapter.identify();
  assert.equal(result.appId, appId);
  assert.equal(result.publisherId, 'pub-1111111111111111');
  assert.equal(result.appName, '测试应用');
  assert.match(result.evidence.join(' '), /应用设置页显式 App ID/);
  assert.equal(env.view.location.href, original);
  assert.deepEqual(env.view.history.state, { retained: true });
  assert.equal(env.view.history.length, 1);
  assert.deepEqual(env.visits, [settingsPath, listPath]);
  assert.equal(env.fixture.state.clicks.length, 0);
  assert.equal(JSON.parse(env.view.sessionStorage.getItem(identityKey)!).appId, appId);
  await env.adapter.identify();
  assert.deepEqual(env.visits, [settingsPath, listPath], 'the same tab reuses the checked identity');
});

test('empty first-use lists can read settings when AdMob omits the grid and search box', async t => {
  const env = emptyApp();
  t.after(() => env.view.close());
  env.doc.querySelector('.ess-table-constraint')!.remove();
  env.doc.querySelector('.toolbar')!.remove();
  assert.equal((await env.adapter.identify()).appId, appId);
  assert.equal(env.view.location.pathname, listPath);
});

test('the observed first-use introduction identifies without clicking its Start button', async t => {
  const env = emptyApp();
  t.after(() => env.view.close());
  let starts = 0;
  const renderIntro = () => {
    env.doc.querySelector('#app')!.innerHTML = '<h1>广告单元</h1><div>创建广告单元以展示广告</div><button>开始</button>';
    env.doc.querySelector('#app button')!.addEventListener('click', () => { starts++; });
  };
  renderIntro();
  env.view.addEventListener('popstate', () => { if (env.view.location.pathname === listPath) renderIntro(); });
  assert.equal((await env.adapter.identify()).appId, appId);
  assert.equal(env.view.location.pathname, listPath);
  assert.equal(env.doc.querySelector('#app button')!.textContent, '开始');
  assert.equal(starts, 0);
  assert.equal(env.fixture.state.clicks.length, 0);
});

test('a generic Start button without the first-use introduction cannot trigger settings navigation', async t => {
  const env = emptyApp();
  t.after(() => env.view.close());
  env.doc.querySelector('#app')!.innerHTML = '<h1>广告单元</h1><button>开始</button>';
  await assert.rejects(env.adapter.identify(), /等待当前应用身份/);
  assert.deepEqual(env.visits, []);
  assert.equal(env.view.sessionStorage.getItem(identityKey), null);
});

test('settings identification waits for its asynchronously rendered App ID', async t => {
  const env = emptyApp();
  t.after(() => env.view.close());
  env.settings(() => {
    env.doc.querySelector('#app')!.innerHTML = '<h1>应用设置</h1>';
    env.view.setTimeout(() => {
      env.doc.querySelector('#app')!.insertAdjacentHTML('beforeend', '<span class="copy-chip-text">' + appId + '</span>');
    }, 15);
  });
  assert.equal((await env.adapter.identify()).appId, appId);
});

test('settings fallback preserves the selected account while visiting settings', async t => {
  const env = emptyApp('https://admob.google.com' + listPath + '?authuser=2');
  t.after(() => env.view.close());
  env.view.addEventListener('popstate', () => assert.equal(env.view.location.search, '?authuser=2'));
  assert.equal((await env.adapter.identify()).appId, appId);
});

for (const [label, value, error] of [
  ['another app', 'ca-app-pub-1111111111111111~9999999999', /App ID 与当前应用路由不一致/],
  ['multiple app IDs', appId + '</span><span class="copy-chip-text">ca-app-pub-9999999999999999~2222222222', /多个不同 App ID/],
] as const) {
  test('settings fallback rejects ' + label + ' and does not save an identity', async t => {
    const env = emptyApp();
    t.after(() => env.view.close());
    env.settings(() => { env.doc.querySelector('#app')!.innerHTML = '<span class="copy-chip-text">' + value + '</span>'; });
    await assert.rejects(env.adapter.identify(), error);
    assert.equal(env.view.sessionStorage.getItem(identityKey), null);
    assert.equal(env.view.location.pathname, listPath);
    assert.equal(env.fixture.state.clicks.length, 0);
  });
}

test('a settings timeout returns to the list and explains how to identify manually', async t => {
  const env = emptyApp();
  t.after(() => env.view.close());
  env.settings(() => { env.doc.querySelector('#app')!.innerHTML = '<h1>应用设置</h1>'; });
  await assert.rejects(env.adapter.identify(), /应用设置.*重新识别/);
  assert.equal(env.view.location.pathname, listPath);
  assert.equal(env.view.sessionStorage.getItem(identityKey), null);
});

test('a user switching apps during settings readback is not sent back to the old app', async t => {
  const env = emptyApp();
  t.after(() => env.view.close());
  const other = '/v2/apps/9999999999/adunits/list';
  env.settings(() => {
    env.view.history.replaceState({}, '', other);
    env.doc.querySelector('#app')!.innerHTML = '<span class="copy-chip-text">' + appId + '</span>';
  });
  await assert.rejects(env.adapter.identify(), /切换|应用设置/);
  assert.equal(env.view.location.pathname, other);
  assert.equal(env.view.sessionStorage.getItem(identityKey), null);
});

test('a settings page with a different application name cannot confirm the old name', async t => {
  const env = emptyApp();
  t.after(() => env.view.close());
  env.settings(() => {
    for (const item of env.doc.querySelectorAll('#sidebar [aria-label]')) item.setAttribute('aria-label', item.getAttribute('aria-label')!.replace('测试应用', '另一应用'));
    env.doc.querySelector('#sidebar .primary-label')!.textContent = '另一应用';
    env.doc.querySelector('#app')!.innerHTML = '<span class="copy-chip-text">' + appId + '</span>';
  });
  await assert.rejects(env.adapter.identify(), /应用名称.*变化|应用名称.*不一致/);
  assert.equal(env.view.sessionStorage.getItem(identityKey), null);
});

test('a link to another application or site cannot authorize the settings fallback', async t => {
  for (const href of ['/v2/apps/9999999999/settings', 'https://example.com' + settingsPath]) {
    const env = emptyApp();
    t.after(() => env.view.close());
    env.doc.querySelector('[href$="/settings"]')!.setAttribute('href', href);
    await assert.rejects(env.adapter.identify(), /应用设置.*重新识别/);
    assert.equal(env.view.location.pathname, listPath);
    assert.deepEqual(env.visits, []);
    assert.equal(env.view.sessionStorage.getItem(identityKey), null);
  }
});

test('an existing ad-unit ID identifies the application without visiting settings', async t => {
  const env = emptyApp();
  t.after(() => env.view.close());
  env.doc.querySelector('#app')!.insertAdjacentHTML('beforeend', '<div class="ad-unit-id-container">ca-app-pub-1111111111111111/3333333003</div>');
  assert.equal((await env.adapter.identify()).appId, appId);
  assert.deepEqual(env.visits, []);
});
