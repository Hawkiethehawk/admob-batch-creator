import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

// Serve every document through Playwright routing. No AdMob requests, real
// accounts, live browser profiles or ad-unit creation are involved.
const script = await readFile(new URL('../dist/admob-batch-creator.user.js', import.meta.url), 'utf8');
const fixture = await readFile(new URL('./live_fixture.html', import.meta.url), 'utf8');
const list = 'https://admob.google.com/v2/apps/2222222222/adunits/list?authuser=2#units';
const appId = 'ca-app-pub-1111111111111111~2222222222';
const report = {
  at: new Date().toISOString(),
  scope: 'Isolated headless Chromium, production userscript and simulated empty AdMob/settings DOM. All network requests intercepted. Not live HubVPS/Tampermonkey acceptance.',
  script: { version: script.match(/@version\s+(\S+)/)?.[1], sha256: createHash('sha256').update(script).digest('hex') },
  cases: [],
};
const browser = await chromium.launch({ headless: true });
try {
  for (const scenario of [
    { name: 'empty grid', grid: true, id: appId, success: true },
    { name: 'first-use page without grid', grid: false, id: appId, success: true },
    { name: 'observed first-use introduction with Start', grid: false, intro: true, id: appId, success: true },
    { name: 'settings ID belongs to another app', grid: true, id: 'ca-app-pub-1111111111111111~9999999999', success: false },
  ]) {
    const context = await browser.newContext();
    try {
      const requests = [];
      await context.route('**/*', async route => {
        requests.push({ url: route.request().url(), method: route.request().method() });
        if (route.request().url().startsWith(list.split('#')[0])) {
          await route.fulfill({ contentType: 'text/html; charset=utf-8', body: fixture });
        } else await route.abort();
      });
      await context.addInitScript(() => {
        const values = new Map();
        window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
        window.GM_setValue = (key, value) => values.set(key, value);
        window.GM_deleteValue = key => values.delete(key);
        window.GM_listValues = () => [...values.keys()];
        window.GM_getTab = callback => callback({});
        window.GM_saveTab = () => {};
        window.GM_addValueChangeListener = () => 1;
        window.GM_removeValueChangeListener = () => {};
        window.__openedWorkers = 0;
        window.GM_openInTab = () => { window.__openedWorkers++; throw new Error('Identity checks must not open a worker'); };
      });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(list);
      await page.evaluate(({ grid, intro, id }) => {
        window.fixture.units.length = 0;
        window.fixture.renderList();
        if (!grid) {
          document.querySelector('.ess-table-constraint').remove();
          document.querySelector('.toolbar').remove();
        }
        const renderIntro = () => {
          document.querySelector('#app').innerHTML = '<h1>广告单元</h1><div>创建广告单元以展示广告</div><button>开始</button>';
          document.querySelector('#app button').addEventListener('click', () => { throw new Error('Identity checks must not click Start'); });
        };
        if (intro) renderIntro();
        window.__identityVisits = [];
        window.addEventListener('popstate', () => {
          window.__identityVisits.push(location.pathname);
          if (intro && location.pathname.endsWith('/adunits/list')) renderIntro();
          if (!location.pathname.endsWith('/settings')) return;
          if (location.search !== '?authuser=2') throw new Error('The account selection was lost');
          document.querySelector('#app').innerHTML = '<h1>应用设置</h1>';
          setTimeout(() => {
            document.querySelector('#app').insertAdjacentHTML('beforeend', '<span class="copy-chip-text">' + id + '</span>');
          }, 30);
        });
      }, scenario);
      await page.addScriptTag({ content: script });
      await page.waitForFunction(success => {
        const text = document.querySelector('#abc-panel-host')?.shadowRoot?.querySelector('.identity-state')?.textContent || '';
        return success ? text.includes('账号与应用已识别') : text.includes('App ID 与当前应用路由不一致');
      }, scenario.success, { timeout: 10000 });
      const actual = await page.evaluate(() => {
        const root = document.querySelector('#abc-panel-host').shadowRoot;
        return {
          url: location.href,
          identity: [...root.querySelectorAll('.identity dd')].map(element => element.textContent),
          status: root.querySelector('.identity-state').textContent,
          cached: sessionStorage.getItem('abc:live-identity:2222222222'),
          visits: window.__identityVisits,
          creates: window.fixture.state.clicks.length,
          workers: window.__openedWorkers,
        };
      });
      assert.equal(actual.url, list);
      assert.equal(actual.creates, 0);
      assert.equal(actual.workers, 0);
      assert.deepEqual(actual.visits, ['/v2/apps/2222222222/settings', '/v2/apps/2222222222/adunits/list']);
      assert.deepEqual(errors, []);
      assert.equal(requests.length, 1, 'SPA identity lookup must not issue any other network requests in the fixture');
      if (scenario.success) {
        assert.equal(JSON.parse(actual.cached).appId, appId);
        assert.ok(actual.identity.includes(appId));
        assert.ok(actual.identity.includes('测试应用'));
      } else assert.equal(actual.cached, null);
      report.cases.push({ name: scenario.name, passed: true, ...actual });
      console.log('PASS ' + scenario.name);
    } finally { await context.close(); }
  }
} finally {
  await browser.close();
  await writeFile(new URL('../docs/identity-empty-browser-' + report.script.version + '.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
}
