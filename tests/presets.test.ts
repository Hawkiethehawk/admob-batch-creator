import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { listPresets, savePreset, deletePreset, normalizePresetConfig } from '../src/presets.ts';
import type { PresetConfig } from '../src/presets.ts';
import { mountPanel } from '../src/panel.ts';
import type { PanelConfig, PanelHandle } from '../src/panel.ts';
import { createBatch, parseInput } from '../src/core.ts';

const identity = { publisherId: 'pub-1111111111111111', appId: 'ca-app-pub-1111111111111111~2222222222', appName: 'App A', evidence: [] };
const config: PresetConfig = { format: 'native', mode: 'manual', execution: 'single', partnerBidding: false, prefix: 'unit_', prefixEnabled: true, rows: [{ name: 'Manual  A', floor: '60.00' }, { name: 'Manual B', floor: '100' }] };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function memory(t: TestContext) {
  const values = new Map<string, unknown>();
  const globals = {
    GM_getValue: (key: string, fallback?: unknown) => structuredClone(values.has(key) ? values.get(key) : fallback),
    GM_setValue: (key: string, value: unknown) => values.set(key, structuredClone(value)),
    GM_listValues: () => [...values.keys()], GM_deleteValue: (key: string) => values.delete(key),
  };
  for (const [name, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => { if (old) Object.defineProperty(globalThis, name, old); else Reflect.deleteProperty(globalThis, name); });
  }
  return values;
}
function ui(t: TestContext) {
  const values = memory(t);
  const dom = new JSDOM('<body></body>', { url: 'https://admob.google.com/v2/apps/2222222222/adunits/list' });
  const old = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
  t.after(() => { if (old) Object.defineProperty(globalThis, 'document', old); else Reflect.deleteProperty(globalThis, 'document'); });
  let panel: PanelHandle;
  const starts: PanelConfig[] = [];
  const no = async () => {};
  panel = mountPanel({ identify: no, preflight: no, start: async config => { starts.push(config); }, pause: no, resume: no, stop: no, retry: no, verify: no, degrade: no, export: no, copy: no, diagnostics: no, probe: no,
    savePreset: async (name, config, id) => { const preset = savePreset(name, config, id); panel.update({ presets: listPresets() }); return preset; },
    deletePreset: async id => { deletePreset(id); panel.update({ presets: listPresets() }); },
  });
  panel.update({ identity, presets: [] });
  const root = dom.window.document.querySelector('#abc-panel-host')!.shadowRoot!;
  const button = (action: string) => root.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!;
  const edit = (label: string, value: string) => {
    const field = root.querySelector<HTMLInputElement | HTMLSelectElement>(`[aria-label="${label}"]`)!;
    assert.ok(field, label); field.value = value;
    field.dispatchEvent(new dom.window.Event(field.tagName === 'SELECT' ? 'change' : 'input'));
  };
  const select = (id: string) => edit('创建预设', id);
  const addRow = (name = 'Manual', floor = '60') => {
    [...root.querySelectorAll('button')].find(button => button.textContent === '增加一行')!.click();
    const line = panel.getConfig().rows.at(-1)!.line;
    edit(`第 ${line} 行广告位名称`, name); edit(`第 ${line} 行底价 USD`, floor);
  };
  t.after(() => { panel.destroy(); dom.window.close(); });
  return { panel, root, dom, starts, values, button, edit, select, addRow };
}

test('presets persist every creation setting and preserve manual names behind generated prefixes', t => {
  const storage = memory(t);
  const preset = savePreset('插页配置', config);
  preset.config.rows[0].name = 'changed';
  assert.deepEqual(listPresets()[0].config, config);
  assert.deepEqual([...storage.keys()], ['abc:v1:preset:' + preset.id]);
});

test('overwriting preserves the preset ID, duplicate names do not overwrite, and deletion affects only its preset', t => {
  const storage = memory(t);
  storage.set('abc:v1:batch:untouched', { intentAt: 'retained' });
  const first = savePreset('One', config), second = savePreset('Two', config);
  assert.throws(() => savePreset('One', config), /同名/);
  const updated = savePreset('Renamed', { ...config, execution: 'paged' }, first.id);
  assert.equal(updated.id, first.id); assert.equal(updated.createdAt, first.createdAt);
  assert.equal(listPresets().length, 2);
  deletePreset(first.id);
  assert.equal(listPresets()[0].id, second.id);
  assert.deepEqual(storage.get('abc:v1:batch:untouched'), { intentAt: 'retained' });
});

test('preset values omit publisher, application, task IDs, submit intent and confirmation', () => {
  const normalized = normalizePresetConfig({ ...config, identity, confirmedIdentity: identity, tasks: [{ intentAt: 'never' }], batchId: 'never' });
  assert.deepEqual(Object.keys(normalized).sort(), ['execution', 'format', 'mode', 'partnerBidding', 'prefix', 'prefixEnabled', 'rows']);
  assert.ok(!JSON.stringify(normalized).includes('intentAt'));
});

test('invalid presets cannot be stored and corrupt catalog entries do not hide healthy presets', t => {
  const storage = memory(t);
  const healthy = savePreset('Healthy', config);
  for (const bad of [
    { ...config, format: '__proto__' }, { ...config, mode: 'unsupported' },
    { ...config, rows: [{ name: 'Bad', floor: '1,00' }] },
    { ...config, rows: [{ name: '', floor: '60' }], prefixEnabled: false },
    { ...config, rows: [{ name: 'A', floor: '60' }, { name: 'B', floor: '60.00' }] },
    { ...config, format: 'rewarded-interstitial', partnerBidding: true, prefixEnabled: false },
  ]) assert.throws(() => normalizePresetConfig(bad));
  storage.set('abc:v1:preset:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', { ...healthy, id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', config: { invalid: true } });
  assert.deepEqual(listPresets().map(preset => preset.id), [healthy.id]);
  assert.throws(() => savePreset(' ', config), /名称/);
});

test('settings-only and nonmanual presets do not require amounts, and partner bidding preserves the selected underlying mode', () => {
  assert.deepEqual(normalizePresetConfig({ ...config, rows: [] }).rows, []);
  for (const mode of ['auto', 'disabled'] as const) {
    const saved = normalizePresetConfig({ ...config, mode, prefixEnabled: false, rows: [{ name: 'Unit', floor: '' }] });
    assert.equal(saved.mode, mode);
  }
  assert.equal(normalizePresetConfig({ ...config, partnerBidding: true, prefixEnabled: false, rows: [{ name: 'Unit', floor: '' }] }).mode, 'manual');
});

test('calling a preset restores settings and rows without starting, and retains its hidden manual names', async t => {
  const f = ui(t), preset = savePreset('Saved', config);
  f.panel.update({ presets: listPresets() }); f.select(preset.id);
  f.button('preset-load').click(); await tick();
  assert.equal(f.panel.getConfig().format, 'native'); assert.equal(f.panel.getConfig().execution, 'single');
  assert.deepEqual(f.panel.getConfig().rows.map(row => row.name), ['unit_60', 'unit_100']);
  assert.equal(f.root.querySelector<HTMLInputElement>('[aria-label="名称前缀"]')!.value, 'unit_');
  assert.equal(f.starts.length, 0);
  const toggle = f.root.querySelector<HTMLInputElement>('[aria-label="批量应用前缀"]')!;
  toggle.checked = false; toggle.dispatchEvent(new f.dom.window.Event('change'));
  assert.deepEqual(f.panel.getConfig().rows.map(row => row.name), ['Manual  A', 'Manual B']);
});

test('a loaded preset previews the current app and requires its own normal confirmation', async t => {
  const f = ui(t), preset = savePreset('Saved', config);
  f.panel.update({ presets: listPresets(), identity: { ...identity, appName: 'App B', appId: 'ca-app-pub-1111111111111111~3333333333' } });
  f.select(preset.id); f.button('preset-load').click(); await tick();
  f.button('start').click(); await tick();
  const preview = f.root.querySelector('[role="dialog"][open]')!;
  assert.match(preview.textContent!, /App B/); assert.match(preview.textContent!, /~3333333333/);
  assert.equal(f.starts.length, 0);
  f.button('confirm-create').click(); await tick();
  assert.equal(f.starts.length, 1); assert.equal(f.starts[0].confirmedIdentity!.appId, 'ca-app-pub-1111111111111111~3333333333');
});

test('saving, overwriting and deleting from the panel keep the catalog synchronized', async t => {
  const f = ui(t);
  f.addRow(); f.edit('预设名称', 'My preset'); f.button('preset-save').click(); await tick();
  assert.equal(listPresets().length, 1);
  const id = listPresets()[0].id;
  assert.equal(f.root.querySelector<HTMLSelectElement>('[aria-label="创建预设"]')!.value, id);
  f.edit('第 1 行底价 USD', '100'); f.button('preset-overwrite').click(); await tick();
  assert.equal(listPresets()[0].id, id); assert.equal(listPresets()[0].config.rows[0].floor, '100');
  f.button('preset-delete').click(); await tick();
  assert.deepEqual(listPresets(), []); assert.equal(f.button('preset-load').disabled, true);
  assert.equal(f.panel.getConfig().rows[0].floor, '100');
});

test('running and paused batches cannot be replaced by a preset through a stale button', async t => {
  const f = ui(t), preset = savePreset('Saved', config);
  f.addRow('Current', '20');
  f.panel.update({ presets: listPresets() }); f.select(preset.id);
  const batch = createBatch(parseInput('Current,20'), identity, 'interstitial', 1, 'single', '', 'controller');
  batch.phase = 'paused'; f.panel.update({ batch });
  const before = f.panel.getConfig();
  assert.equal(f.button('preset-load').disabled, true);
  f.button('preset-load').disabled = false; f.button('preset-load').click(); await tick();
  assert.deepEqual(f.panel.getConfig(), before); assert.equal(f.starts.length, 0);
  assert.match(f.root.querySelector('.notice')!.textContent!, /当前批次/);
});

test('calling an empty preset is not overwritten by a restored draft or its later updates', async t => {
  const f = ui(t);
  const batch = createBatch(parseInput('Old,20'), identity, 'interstitial', 1, 'paged', '', 'controller');
  f.panel.update({ batch });
  const preset = savePreset('Settings only', { ...config, rows: [] });
  f.panel.update({ presets: listPresets() }); f.select(preset.id); f.button('preset-load').click(); await tick();
  f.panel.update({ batch });
  assert.equal(f.panel.getConfig().format, 'native'); assert.deepEqual(f.panel.getConfig().rows, []);
  assert.equal(f.button('start').disabled, true);
});
