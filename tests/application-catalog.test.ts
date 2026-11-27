import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { AdMobAdapter } from '../src/adapter.ts';

const publisher = 'pub-1111111111111111';
const apps = Array.from({ length: 5 }, (_, index) => ({ appId: 'ca-app-' + publisher + '~' + String(2200000000 + index), appName: index < 2 ? 'Same Name' : 'App ' + index, storeId: 'com.example.app' + index, publisherId: publisher, evidence: [] }));
function row(index: number) {
  const app = apps[index]; return `<div class="particle-table-row" role="row"><ess-cell essfield="app_mgmt_app"><span class="primary-label-text">${app.appName}</span><span class="secondary-label">Android</span></ess-cell><ess-cell essfield="app_mgmt_external_id"><material-icon>content_copy</material-icon><span>ca-app-${publisher}~</span><span>${app.appId.split('~')[1]}</span></ess-cell><ess-cell essfield="app_mgmt_store_id">${app.storeId}</ess-cell>${index === 0 ? '' : `<a href="/v2/apps/${app.appId.split('~')[1]}/adunits/list?pub=${publisher}">4 个有效</a>`}</div>`;
}
function fixture(delay = false) {
  const dom = new JSDOM('<body><div role="grid" aria-label="应用"></div><div class="wrap-content"><div class="selected"></div><div class="pager-buttons"><button class="first" aria-label="转到首页"></button><button class="next" aria-label="转到下一页"></button></div></div></body>', { url: 'https://admob.google.com/v2/apps/list?pub=' + publisher, pretendToBeVisual: true });
  const doc = dom.window.document; let page = 0;
  const render = () => { doc.querySelector('[role=grid]')!.innerHTML = Array.from({ length: Math.min(2, 5 - page * 2) }, (_, i) => row(page * 2 + i)).join(''); };
  const update = (next: number) => {
    page = next; doc.querySelector('.selected')!.textContent = `第 ${page * 2 + 1} - ${Math.min(5, page * 2 + 2)} 行，共 5 行`;
    doc.querySelector('.first')!.setAttribute('aria-disabled', String(page === 0)); doc.querySelector('.next')!.setAttribute('aria-disabled', String(page === 2));
    if (delay) dom.window.setTimeout(render, 8); else render();
  };
  doc.querySelector('.next')!.addEventListener('click', () => update(page + 1)); doc.querySelector('.first')!.addEventListener('click', () => update(0)); update(0); if (delay) render();
  return { dom, doc, adapter: new AdMobAdapter(doc, 2000) };
}
test('all-apps scanning reads explicit split IDs, zero-ad-unit apps, duplicate names and all pages', async t => {
  const env = fixture(true); t.after(() => env.dom.window.close());
  const current = env.adapter.readApplications(); assert.equal(current.complete, false); assert.equal(current.apps.length, 2);
  const found = await env.adapter.scanApplications(); assert.equal(found.complete, true); assert.equal(found.total, 5); assert.deepEqual(found.apps.map(app => app.appId), apps.map(app => app.appId));
  assert.equal(found.apps[0].appName, found.apps[1].appName); assert.notEqual(found.apps[0].storeId, found.apps[1].storeId);
  assert.match(env.doc.querySelector('.selected')!.textContent!, /第 1 - 2/);
});
test('conflicting app IDs, routes or publishers cannot be selected from a row', t => {
  const env = fixture(); t.after(() => env.dom.window.close());
  const link = env.doc.querySelector('a')!; link.setAttribute('href', '/v2/apps/9999999999/adunits/list?pub=' + publisher);
  assert.throws(() => env.adapter.readApplications(), /冲突/); link.remove();
  env.doc.querySelector('ess-cell[essfield=app_mgmt_external_id]')!.textContent = 'ca-app-pub-9999999999999999~2200000000';
  assert.throws(() => env.adapter.readApplications(), /发布商/);
});
test('cross-app navigation proves the explicit target app ID before accepting an identically named app', async t => {
  const env = fixture(); t.after(() => env.dom.window.close()); const routes: string[] = [];
  env.dom.window.addEventListener('popstate', () => {
    const path = env.dom.window.location.pathname; routes.push(path);
    if (path.endsWith('/settings')) env.doc.body.innerHTML = `<span class="primary-label">${apps[1].appName}</span><p>${apps[1].appId}</p>`;
    else env.doc.body.innerHTML = `<span class="primary-label">${apps[1].appName}</span><div role="grid" aria-label="广告单元"></div><button aria-label="添加广告单元">添加广告单元</button><input aria-label="按广告单元名称搜索">`;
  });
  const observed = await env.adapter.openApplication(apps[1]); assert.equal(observed.appId, apps[1].appId); assert.ok(routes[0].endsWith('/settings')); assert.ok(routes.at(-1)!.endsWith('/adunits/list'));
});
test('first-use empty app pages become create flows only after explicit prepare, not identity or home', async t => {
  const html = readFileSync(new URL('./live_fixture.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: 'https://admob.google.com/v2/apps/2222222222/adunits/list', runScripts: 'dangerously', pretendToBeVisual: true }); t.after(() => dom.window.close());
  const adapter = new AdMobAdapter(dom.window.document, 1500), identity = await adapter.identify();
  const fixture = (dom.window as unknown as { fixture: { renderFormats(): void; state: { clicks: unknown[] } } }).fixture;
  dom.window.document.querySelector('main')!.innerHTML = '<h1>创建广告单元以展示广告</h1><button>开始</button>';
  let starts = 0; dom.window.document.querySelector('main button')!.addEventListener('click', () => { starts++; fixture.renderFormats(); });
  await adapter.identify(); await adapter.home(identity); assert.equal(starts, 0);
  await adapter.prepare(identity, 'interstitial', 'first unit', '60', async () => {}); assert.equal(starts, 1); assert.equal(fixture.state.clicks.length, 0);
});
