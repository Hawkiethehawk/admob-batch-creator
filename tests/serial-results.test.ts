import test from 'node:test';
import assert from 'node:assert/strict';
import { copyDetailedResults, exportCsv } from '../src/core.ts';
import { filterResults } from '../src/result-filter.ts';
import { environment, apps, settled } from './helpers/serial-environment.ts';
import type { CreationGroup } from '../src/serial-model.ts';

const group: CreationGroup = { format: 'interstitial', mode: 'manual', partnerBidding: false, prefix: '', prefixEnabled: false, rows: [{ name: 'one', floor: '60' }, { name: 'two', floor: '100' }] };
test('one copy operation includes every app and all five fields, including rows without an ID', async t => {
  const env = environment(t), controller = env.controller(); await controller.start({ apps, groups: [group] }); await settled(controller);
  const text = copyDetailedResults(controller.batches), rows = text.split('\r\n').map(row => row.split('\t'));
  assert.deepEqual(rows[0], ['应用名称', '广告位类型', '出价方式', '广告位名称', '广告位ID']); assert.equal(rows.length, 5);
  assert.ok(rows.slice(1).every(row => row.length === 5 && row[0] === 'Same App' && row[1] === '插页式' && row[2] === 'waterfall'));
  const waiting = structuredClone(controller.batches); delete waiting[1].tasks[1].actual;
  const pending = copyDetailedResults(waiting).split('\r\n'); assert.equal(pending.length, 5); assert.ok(pending.at(-1)!.endsWith('\t'));
});
test('multiple history selections de-duplicate a batch and copy the whole selection at once', async t => {
  const env = environment(t), controller = env.controller(); await controller.start({ apps, groups: [group] }); await settled(controller);
  const first = controller.plan!, firstBatch = controller.batches[0];
  await controller.start({ apps: [apps[0]], groups: [group] }); await settled(controller);
  const selection = 'plan:' + first.id + '|batch:' + apps[0].appId + ':' + firstBatch.id + '|plan:' + controller.plan!.id;
  let copied = ''; t.mock.method(globalThis, 'GM_setClipboard', (value: string) => { copied = value; });
  await controller.viewHistory(selection); controller.copy(selection);
  assert.equal(copied.split('\r\n').length, 7); assert.equal(new Set(copied.split('\r\n').slice(1).map(row => row.split('\t')[4])).size, 6);
});
test('history enrichment fills missing saved fields by original ID without creating or dropping filtered-out tasks', async t => {
  const env = environment(t), controller = env.controller(); await controller.start({ apps, groups: [group] }); await settled(controller);
  const batch = controller.batches[0], before = batch.tasks.map(task => task.actual!.unitId), count = env.created.length;
  for (const task of batch.tasks) { delete task.actual!.floor; delete task.actual!.mode; delete task.actual!.currency; delete task.actual!.partnerBidding; }
  env.values.set('abc:v1:batch:' + batch.identity.publisherId + ':' + batch.identity.appId + ':' + batch.id, structuredClone(batch));
  const history = 'batch:' + batch.identity.appId + ':' + batch.id;
  await controller.enrichHistory(history, { query: 'one' });
  const saved = env.values.get('abc:v1:batch:' + batch.identity.publisherId + ':' + batch.identity.appId + ':' + batch.id) as typeof batch;
  assert.equal(saved.tasks.length, 2); assert.equal(saved.tasks[0].actual!.floor, '60'); assert.equal(saved.tasks[0].actual!.partnerBidding, false); assert.ok(saved.tasks[0].historyCheckedAt);
  assert.equal(saved.tasks[1].actual!.mode, undefined); assert.equal(env.created.length, count); assert.deepEqual(saved.tasks.map(task => task.actual!.unitId), before);
  const csv = exportCsv(saved); for (const header of ['应用名称', 'App ID', '广告格式', '请求合作平台出价', '实际合作平台出价', '请求底价模式', '实际底价', '预设组名称', '来源预设名称']) assert.ok(csv.includes(header));
});
test('history filters keep source batches intact while matching app ID, format and group', async t => {
  const env = environment(t), controller = env.controller(); await controller.start({ apps, groups: [group] }); await settled(controller);
  controller.batches[0].presetGroupId = 'group-one'; controller.batches[0].presetGroupName = 'Group One';
  const result = filterResults(controller.batches, { appId: apps[0].appId, presetGroupId: 'group-one', format: 'interstitial', query: controller.batches[0].tasks[0].actual!.unitId });
  assert.equal(result[0].tasks.length, 1); assert.equal(result[1].tasks.length, 0); assert.equal(controller.batches[0].tasks.length, 2);
});
test('clipboard escapes tabbed names and spreadsheet formulas without splitting the five columns', async t => {
  const env = environment(t), controller = env.controller(); await controller.start({ apps: [apps[0]], groups: [group] }); await settled(controller);
  const batch = structuredClone(controller.batches[0]); batch.identity.appName = '=danger'; batch.tasks[0].actual!.name = 'a\tb\nc'; batch.tasks[0].actual!.partnerBidding = true;
  const text = copyDetailedResults([batch]); assert.ok(text.includes("'=danger\t插页式\tbidding\t\"a\tb\nc\"\t"));
});
