import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mountWorkspace } from '../src/workspace-panel.ts';
import { listTemplates, saveTemplate, deleteTemplate } from '../src/templates.ts';
import { listPresetGroups, savePresetGroup, deletePresetGroup } from '../src/preset-groups.ts';
import { savePreset } from '../src/presets.ts';
import { createSerialPlan, flattenGroups } from '../src/serial-model.ts';
import type { SerialConfig } from '../src/serial-model.ts';
import { apps, environment } from './helpers/serial-environment.ts';
import type { ResultFilter } from '../src/result-filter.ts';

const tick = () => new Promise(resolve => setImmediate(resolve));
function ui(t: TestContext) {
  const env = environment(t), floors = ['500', '450', '400', '350', '300', '250', '200', '150', '100', '60'];
  const base = { mode: 'manual' as const, execution: 'paged' as const, prefix: '', prefixEnabled: false };
  const presets = [savePreset('竞价开屏', { ...base, format: 'app-open', partnerBidding: true, rows: [{ name: 'admob_open', floor: '' }, { name: 'admob_open_share', floor: '' }] }),
    savePreset('标准插屏', { ...base, format: 'interstitial', partnerBidding: false, rows: floors.map(floor => ({ name: 'admob_int_' + floor, floor })) }),
    savePreset('标准开屏', { ...base, format: 'app-open', partnerBidding: false, rows: floors.map(floor => ({ name: 'admob_open_' + floor, floor })) })];
  const starts: SerialConfig[] = [], copies: { id?: string; filter?: ResultFilter }[] = [], historyViews: string[] = [];
  const no = async () => {};
  const panel = mountWorkspace({ identify: no, start: async config => { starts.push(structuredClone(config)); }, pause: no, resume: no, stop: no, verify: no, retry: no, recordId: no,
    saveTemplate: async (name, groups, id) => { const saved = saveTemplate(name, groups, id); panel.update({ templates: listTemplates() }); return saved; },
    deleteTemplate: async id => { deleteTemplate(id); panel.update({ templates: listTemplates() }); },
    savePresetGroup: async (name, ids, id) => { const saved = savePresetGroup(name, ids, id); panel.update({ presetGroups: listPresetGroups() }); return saved; },
    deletePresetGroup: async id => { deletePresetGroup(id); panel.update({ presetGroups: listPresetGroups() }); },
    viewHistory: async id => { historyViews.push(id); }, restoreHistory: no, enrichHistory: no, export: no,
    copy: async id => { copies.push({ id }); }, diagnostics: no,
  });
  panel.update({ catalog: { publisherId: apps[0].publisherId, apps, total: 2, complete: true }, templates: listTemplates(), presetGroups: [] });
  const root = env.dom.window.document.querySelector('#abc-panel-host')!.shadowRoot!;
  const button = (action: string) => { const found = root.querySelector<HTMLButtonElement>('[data-action="' + action + '"]'); assert.ok(found, action); return found; };
  const click = async (action: string) => { const target = button(action); assert.equal(target.disabled, false, action); target.click(); await tick(); };
  const edit = (label: string, value: string) => { const target = root.querySelector<HTMLInputElement | HTMLSelectElement>('[aria-label="' + label + '"]'); assert.ok(target, label); target.value = value; target.dispatchEvent(new env.dom.window.Event(target.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); };
  const group = async () => { for (const preset of presets) { edit('加入预设组的预设', preset.id); await click('group-add-preset'); } edit('预设组名称', '22条标准组'); await click('group-save'); return listPresetGroups()[0]; };
  t.after(() => panel.destroy());
  return { ...env, panel, root, presets, starts, copies, historyViews, button, click, edit, group };
}
test('the workspace exposes only serial creation and preset groups reference existing presets without inline ad-unit fields', async t => {
  const view = ui(t); assert.equal(view.root.querySelector('[aria-label="执行方式"]'), null); assert.equal(view.root.querySelector('[data-action="preset-append"]'), null);
  const section = [...view.root.querySelectorAll('section')].find(section => section.querySelector('h3')?.textContent === '预设组')!;
  assert.equal(section.querySelector('input[aria-label*="广告位名称"],input[aria-label*="底价"]'), null);
  const group = await view.group(); assert.equal(group.presetIds.length, 3); await view.click('group-use');
  assert.equal([...view.root.querySelectorAll('section')].find(section => section.querySelector('h3')?.textContent === '预设内容')!.hidden, true);
  assert.equal(view.panel.getConfig().presetGroupId, group.id); assert.equal(flattenGroups(view.panel.getConfig().groups).length, 22);
  for (const checkbox of view.root.querySelectorAll<HTMLInputElement>('.app-list input')) checkbox.click();
  await view.click('start'); const dialog = view.root.querySelector('dialog')!; assert.equal(dialog.open, true);
  assert.match(dialog.textContent!, /2 个应用 × 每个应用 22 条 = 共 44 条/); assert.equal(dialog.querySelectorAll('tbody tr').length, 22); assert.equal(view.starts.length, 0);
  await view.click('confirm-create'); assert.equal(view.starts.length, 1); assert.equal(view.starts[0].apps.length, 2); assert.equal(view.starts[0].presetGroupId, group.id);
});
test('bound preset deletion is disabled in the UI and rejected by the backing operation', async t => {
  const view = ui(t); await view.group(); view.edit('创建预设', view.presets[0].id);
  const target = view.button('preset-delete'); assert.equal(target.disabled, true); assert.match(target.title, /22条标准组/);
  target.disabled = false; target.click(); await tick(); assert.match(view.root.querySelector('[role=status]')!.textContent!, /不能删除/); assert.equal(listTemplates().length, 3);
  await view.click('group-delete'); view.edit('创建预设', view.presets[0].id); assert.equal(view.button('preset-delete').disabled, false);
  assert.equal(listTemplates().length, 3, 'deleting a group preserves its presets');
});
test('history exposes all dimensions and copying includes every selected app even when display filters hide rows', async t => {
  const view = ui(t), source = await view.group(), snapshot = createSerialPlan({ apps, groups: listTemplates().flatMap(p => p.groups), presetGroupId: source.id }, crypto.randomUUID(), view.dom.window.location.href);
  for (const batch of snapshot.batches) { batch.presetGroupId = source.id; batch.presetGroupName = source.name; }
  view.panel.update({ viewedBatches: snapshot.batches, history: [{ id: 'plan:' + snapshot.plan.id, label: source.name }, { id: 'batch:' + apps[0].appId + ':' + snapshot.batches[0].id, label: 'One batch' }] });
  const history = view.root.querySelector<HTMLSelectElement>('[aria-label="任务历史"]')!;
  assert.equal(history.multiple, true); for (const item of history.options) item.selected = item.value !== ''; history.dispatchEvent(new view.dom.window.Event('change')); await tick();
  assert.ok(view.historyViews[0].includes('|')); view.panel.update({ viewedBatches: snapshot.batches });
  const headers = view.root.querySelector('.result-table thead')!.textContent!;
  for (const text of ['AdMob App ID', '预设组', '广告位名称', '广告类型', '是否竞价', '请求底价设置', '实际底价设置']) assert.ok(headers.includes(text));
  assert.ok(view.root.querySelector('.result-table tbody')!.textContent!.includes(apps[0].appId));
  view.edit('按应用筛选结果', apps[1].appId); view.edit('按广告类型筛选结果', 'interstitial');
  assert.equal(view.root.querySelectorAll('.result-table tbody tr').length, 10);
  await view.click('copy'); assert.equal(view.copies[0].filter, undefined); assert.ok(view.copies[0].id?.includes('|'));
});
