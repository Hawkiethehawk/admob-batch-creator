import test from 'node:test';
import assert from 'node:assert/strict';
import { environment, apps, settled } from './helpers/serial-environment.ts';
import { savePreset } from '../src/presets.ts';
import { resolvePresetGroup, savePresetGroup } from '../src/preset-groups.ts';
import { exportCsv } from '../src/core.ts';
import type { CreationGroup } from '../src/serial-model.ts';
import { batchKey, createSerialPlan } from '../src/serial-model.ts';

const group: CreationGroup = { format: 'interstitial', mode: 'manual', partnerBidding: false, prefix: '', prefixEnabled: false, rows: [{ name: 'one', floor: '60' }, { name: 'two', floor: '100' }] };
test('two apps execute in strict order on one page with unique IDs and exact per-row settings', async t => {
  const env = environment(t);
  const presets = [savePreset('Bidding', { ...group, format: 'app-open', partnerBidding: true, execution: 'single', rows: [{ name: 'admob_open', floor: '' }] }),
    savePreset('Standard', { ...group, execution: 'single' })];
  const source = savePresetGroup('Mixed', presets.map(p => p.id)), resolved = resolvePresetGroup(source.id), controller = env.controller();
  await controller.start({ apps, groups: resolved.groups, presetGroupId: source.id }); await settled(controller);
  assert.equal(controller.plan?.phase, 'done', controller.plan?.reason); assert.equal(env.created.length, 6); assert.equal(env.hooks.peakActive, 1);
  assert.deepEqual(env.created.map(actual => actual.appId), [apps[0].appId, apps[0].appId, apps[0].appId, apps[1].appId, apps[1].appId, apps[1].appId]);
  assert.deepEqual(env.created.map(actual => actual.name), ['admob_open', 'one', 'two', 'admob_open', 'one', 'two']);
  assert.ok(controller.batches.every(batch => batch.tasks.every(task => task.status === 'success' && task.attempts === 1)));
  assert.equal(new Set(env.created.map(actual => actual.unitId)).size, 6);
  const csv = exportCsv(controller.batches[0]); assert.ok(csv.includes('不适用（合作平台出价）')); assert.ok(csv.includes('插页式')); assert.ok(csv.includes('开屏'));
  for (let i = 1; i < env.created.length; i++) assert.ok(env.events.indexOf('verify:' + env.created[i - 1].appId + ':' + env.created[i - 1].name) < env.events.indexOf('submit:' + env.created[i].appId + ':' + env.created[i].name));
});
test('a saved ID survives reload and verification never resubmits that task', async t => {
  const env = environment(t), first = env.controller(); env.hooks.failVerify = true;
  await first.start({ apps: [apps[0]], groups: [group] }); await settled(first);
  assert.equal(first.plan?.phase, 'paused'); assert.equal(env.created.length, 1);
  const id = first.batches[0].tasks[0].actual?.unitId; assert.ok(id); first.release?.(); first.release = undefined;
  await new Promise(resolve => setImmediate(resolve));
  const restored = env.controller(); await restored.load(); await restored.verify();
  assert.equal(restored.batches[0].tasks[0].status, 'success'); assert.equal(env.created.length, 1);
  await restored.resume(); await settled(restored);
  assert.equal(restored.plan?.phase, 'done'); assert.equal(env.created.length, 2); assert.equal(restored.batches[0].tasks[0].actual?.unitId, id); assert.equal(restored.batches[0].tasks[0].attempts, 1);
});
test('stopping during preparation prevents submission and keeps later apps untouched', async t => {
  const env = environment(t), controller = env.controller(); let release!: () => void;
  env.hooks.prepare = () => new Promise<void>(resolve => { release = resolve; });
  await controller.start({ apps, groups: [group] });
  while (!release) await new Promise(resolve => setImmediate(resolve)); controller.stop(); release(); await settled(controller);
  assert.equal(env.created.length, 0); assert.ok(controller.plan?.stoppedAt);
  assert.ok(controller.batches[1].tasks.every(task => task.status === 'stopped' && task.attempts === 0));
  await assert.rejects(controller.resume(), /不能继续/);
});
test('a change of app before the final native click pauses without creating anything', async t => {
  const env = environment(t), controller = env.controller(); env.hooks.beforeSubmit = () => controller.pause('External change');
  await controller.start({ apps: [apps[0]], groups: [group] }); await settled(controller);
  assert.equal(env.created.length, 0); assert.equal(controller.batches[0].tasks[0].status, 'uncertain'); assert.ok(controller.batches[0].tasks[0].intentAt);
  await assert.rejects(controller.resume(), /先核验/);
});
test('a preset edited after preview cannot silently change a confirmed group', async t => {
  const env = environment(t), controller = env.controller();
  const one = savePreset('One', { ...group, execution: 'single' }), two = savePreset('Two', { ...group, execution: 'single', format: 'app-open' });
  const source = savePresetGroup('Both', [one.id, two.id]), snapshot = resolvePresetGroup(source.id).groups;
  savePreset('One', { ...one.config, rows: [{ name: 'changed', floor: '200' }] }, one.id);
  await assert.rejects(controller.start({ apps: [apps[0]], groups: snapshot, presetGroupId: source.id }), /内容已更新/);
  assert.equal(env.created.length, 0); assert.ok(![...env.values.keys()].some(key => key.startsWith('abc:v1:batch:')));
  const next = env.controller(); await next.start({ apps: [apps[0]], groups: [group] }); await settled(next);
  assert.equal(next.plan?.phase, 'done', 'a failed preview must not retain the publisher lock');
});

test('verifying a selected history plan updates the live paused plan before resuming', async t => {
  const env = environment(t), controller = env.controller(); env.hooks.failVerify = true;
  await controller.start({ apps: [apps[0]], groups: [group] }); await settled(controller);
  const selection = 'plan:' + controller.plan!.id; await controller.viewHistory(selection); await controller.verify(selection);
  assert.equal(controller.batches[0].tasks[0].status, 'success'); assert.equal(env.created.length, 1);
  await controller.resume(); await settled(controller);
  assert.equal(controller.plan?.phase, 'done'); assert.equal(env.created.length, 2); assert.equal(controller.batches[0].tasks[0].attempts, 1);
});

test('history restoration cannot replace another unfinished plan and releases a rejected restore lock', async t => {
  const env = environment(t), first = env.controller(); env.hooks.failVerify = true;
  await first.start({ apps: [apps[0]], groups: [group] }); await settled(first); first.release?.(); first.release = undefined;
  await new Promise(resolve => setImmediate(resolve));
  const other = createSerialPlan({ apps: [apps[1]], groups: [group] }, crypto.randomUUID(), env.dom.window.location.href);
  env.values.set('abc:v1:plan:' + apps[0].publisherId + ':' + other.plan.id, other.plan);
  for (const batch of other.batches) env.values.set('abc:v1:' + batchKey(batch), batch);
  const controller = env.controller(); await assert.rejects(controller.restoreHistory('plan:' + other.plan.id), /还有未完成计划/);
  assert.equal(env.created.length, 1); assert.equal(controller.release, undefined);
  const restored = env.controller(); await restored.load(); assert.equal(restored.plan?.id, first.plan?.id);
});
test('damaged app references in a plan cannot dispatch to an unconfirmed app', async t => {
  const env = environment(t), first = env.controller(); env.hooks.failVerify = true;
  await first.start({ apps, groups: [group] }); await settled(first); first.release?.(); first.release = undefined;
  const key = 'abc:v1:plan:' + apps[0].publisherId + ':' + first.plan!.id;
  const damaged = structuredClone(first.plan!); damaged.batches.reverse(); env.values.set(key, damaged);
  await assert.rejects(env.controller().load(), /顺序或批次归属损坏/); assert.equal(env.created.length, 1);
});
