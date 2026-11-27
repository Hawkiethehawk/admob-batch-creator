import test from 'node:test';
import assert from 'node:assert/strict';
import { savePreset, deletePreset, listPresets, presetBindings } from '../src/presets.ts';
import { savePresetGroup, deletePresetGroup, resolvePresetGroup, listPresetGroups } from '../src/preset-groups.ts';
import { saveTemplate } from '../src/templates.ts';
import { createSerialPlan, flattenGroups } from '../src/serial-model.ts';
import type { PresetConfig } from '../src/presets.ts';
import { apps, environment } from './helpers/serial-environment.ts';

export const floorValues = ['500', '450', '400', '350', '300', '250', '200', '150', '100', '60'];
function config(format: PresetConfig['format'], rows: PresetConfig['rows'], partnerBidding = false): PresetConfig {
  return { format, mode: 'manual', execution: 'paged', partnerBidding, prefix: '', prefixEnabled: false, rows };
}
export function threePresets() {
  return [savePreset('开屏竞价', config('app-open', [{ name: 'admob_open', floor: '' }, { name: 'admob_open_share', floor: '' }], true)),
    savePreset('插屏瀑布流', config('interstitial', floorValues.map(floor => ({ name: 'admob_int_' + floor, floor })))),
    savePreset('开屏瀑布流', config('app-open', floorValues.map(floor => ({ name: 'admob_open_' + floor, floor }))))];
}
test('preset groups store only existing preset references and preserve the exact requested 22-row order', t => {
  const env = environment(t), presets = threePresets();
  const saved = savePresetGroup('22 条组合', presets.map(preset => preset.id));
  assert.deepEqual(Object.keys(saved).sort(), ['createdAt', 'id', 'name', 'presetIds', 'schema', 'updatedAt']);
  const rows = flattenGroups(resolvePresetGroup(saved.id).groups);
  assert.deepEqual(rows.map(row => row.name), ['admob_open', 'admob_open_share', ...floorValues.map(f => 'admob_int_' + f), ...floorValues.map(f => 'admob_open_' + f)]);
  assert.ok(rows.slice(0, 2).every(row => row.partnerBidding && row.mode === 'disabled' && row.floor === ''));
  assert.ok(rows.slice(2).every(row => !row.partnerBidding && row.mode === 'manual'));
  const plan = createSerialPlan({ apps, groups: resolvePresetGroup(saved.id).groups, presetGroupId: saved.id }, crypto.randomUUID(), env.dom.window.location.href);
  assert.equal(plan.batches.length, 2); assert.ok(plan.batches.every(batch => batch.execution === 'single' && batch.concurrency === 1 && batch.tasks.length === 22));
  assert.equal(new Set(plan.batches.flatMap(batch => batch.tasks.map(task => task.id))).size, 44);
});
test('a bound preset cannot be deleted until every group reference is removed', t => {
  environment(t); const presets = threePresets();
  const one = savePresetGroup('One', [presets[0].id, presets[1].id]), two = savePresetGroup('Two', [presets[0].id, presets[2].id]);
  assert.deepEqual(new Set(presetBindings(presets[0].id)), new Set(['One', 'Two']));
  assert.throws(() => deletePreset(presets[0].id), /不能删除/); deletePresetGroup(one.id);
  assert.throws(() => deletePreset(presets[0].id), /不能删除/); deletePresetGroup(two.id); deletePreset(presets[0].id);
  assert.equal(listPresets().length, 2); assert.equal(listPresetGroups().length, 0);
});
test('groups resolve updated preset contents but a confirmed plan keeps its snapshot', t => {
  const env = environment(t), presets = threePresets(), group = savePresetGroup('Combo', presets.map(preset => preset.id));
  const plan = createSerialPlan({ apps: [apps[0]], groups: resolvePresetGroup(group.id).groups }, crypto.randomUUID(), env.dom.window.location.href);
  savePreset('插屏瀑布流', { ...presets[1].config, rows: [{ name: 'changed', floor: '42' }] }, presets[1].id);
  assert.equal(flattenGroups(resolvePresetGroup(group.id).groups)[2].name, 'changed'); assert.equal(plan.batches[0].tasks[2].name, 'admob_int_500');
  assert.throws(() => deletePreset(presets[1].id), /不能删除/);
});
test('groups require multiple distinct saved presets and cannot store inline ad units', t => {
  environment(t); const presets = threePresets();
  for (const ids of [[], [presets[0].id], [presets[0].id, presets[0].id], [presets[0].id, crypto.randomUUID()]]) assert.throws(() => savePresetGroup('Bad', ids));
  assert.throws(() => saveTemplate('Inline combination', resolvePresetGroup(savePresetGroup('Existing', presets.map(p => p.id)).id).groups), /单个预设/);
  assert.equal(listPresets().length, 3);
});
test('changing group membership changes execution order and unbinds only removed presets', t => {
  environment(t); const presets = threePresets(), group = savePresetGroup('Combo', presets.map(p => p.id));
  savePresetGroup('Combo', [presets[2].id, presets[1].id], group.id);
  assert.equal(flattenGroups(resolvePresetGroup(group.id).groups)[0].name, 'admob_open_500');
  deletePreset(presets[0].id); assert.throws(() => deletePreset(presets[1].id), /不能删除/);
});
