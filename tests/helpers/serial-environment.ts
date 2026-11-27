import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import type { Actual, Adapter, Identity } from '../../src/types.ts';
import type { AppTarget, SerialAdapter, SerialRequest } from '../../src/serial-model.ts';
import { SerialController } from '../../src/serial-controller.ts';
import type { WorkspacePanel } from '../../src/workspace-panel.ts';

export const publisherId = 'pub-1111111111111111';
export const apps: AppTarget[] = [
  { publisherId, appId: 'ca-app-' + publisherId + '~2222222222', appName: 'Same App', storeId: 'com.example.one', evidence: [] },
  { publisherId, appId: 'ca-app-' + publisherId + '~3333333333', appName: 'Same App', storeId: 'com.example.two', evidence: [] },
];
export function environment(t: TestContext, options: { realThrottle?: boolean } = {}) {
  const values = new Map<string, unknown>(), held = new Set<string>(), readBack = new Set<string>(), writes: { key: string; value: unknown }[] = [];
  const dom = new JSDOM('<body></body>', { url: 'https://admob.google.com/v2/apps/list?pub=' + publisherId, pretendToBeVisual: true });
  const globals: Record<string, unknown> = {
    window: dom.window, document: dom.window.document, location: dom.window.location,
    navigator: { locks: { request: async (name: string, options: { ifAvailable?: boolean }, callback: (lock: object | null) => unknown) => {
      if (held.has(name)) { if (options.ifAvailable) return callback(null); throw new Error('Unexpected concurrent test lock'); }
      held.add(name); try { return await callback({ name }); } finally { held.delete(name); }
    } } },
    GM_getValue: (key: string, fallback?: unknown) => {
      // Throttle timing itself is covered by gm tests and real Chromium.
      // These tests focus on ownership, app order and recovery without waits.
      const immediate = readBack.delete(key);
      if (!options.realThrottle && key.startsWith('abc:v1:lastClick:') && !immediate) return { at: 0, pending: false };
      return structuredClone(values.has(key) ? values.get(key) : fallback);
    },
    GM_setValue: (key: string, value: unknown) => { values.set(key, structuredClone(value)); readBack.add(key); writes.push({ key, value: structuredClone(value) }); },
    GM_deleteValue: (key: string) => values.delete(key), GM_listValues: () => [...values.keys()],
    GM_addValueChangeListener: () => 1, GM_removeValueChangeListener: () => {},
    GM_openInTab: () => { throw new Error('Serial runtime must never open a worker tab'); }, GM_setClipboard: () => {},
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else Reflect.deleteProperty(globalThis, key); });
  }
  t.after(() => dom.window.close());
  let current: Identity = apps[0], prepared: SerialRequest | undefined, last: Actual | undefined, active = 0;
  const created: Actual[] = [], events: string[] = [], navigated: string[] = [];
  const hooks = { failVerify: false, prepare: undefined as undefined | (() => Promise<void>), beforeSubmit: undefined as undefined | (() => void), peakActive: 0 };
  const adapter: Adapter & SerialAdapter = {
    identify: async () => structuredClone(current), home: async () => {}, diagnostics: () => ({}),
    lookup: async () => ({ complete: true, matches: [] }),
    readApplications: () => ({ publisherId, apps: structuredClone(apps), total: apps.length, complete: true }),
    scanApplications: async () => ({ publisherId, apps: structuredClone(apps), total: apps.length, complete: true }),
    openApplication: async (target) => { current = structuredClone(target); navigated.push(target.appId); dom.window.history.replaceState({}, '', '/v2/apps/' + target.appId.split('~')[1] + '/adunits/list'); return structuredClone(current); },
    prepare: async (identity, format, name, floor, checkpoint, mode = 'manual', partnerBidding = false) => {
      assert.equal(identity.appId, current.appId); active++; hooks.peakActive = Math.max(hooks.peakActive, active);
      prepared = { name, floor, format, mode, partnerBidding }; await checkpoint(); if (hooks.prepare) await hooks.prepare(); await checkpoint(); events.push('prepare:' + identity.appId + ':' + name);
    },
    submit: async beforeClick => {
      hooks.beforeSubmit?.(); beforeClick?.(); assert.ok(prepared);
      const intent = [...writes].reverse().find(write => write.key.startsWith('abc:v1:batch:') && JSON.stringify(write.value).includes('提交意图已持久化'));
      assert.ok(intent, 'durable submission intent precedes native create');
      last = { ...prepared, publisherId: current.publisherId, appId: current.appId, unitId: 'ca-app-' + publisherId + '/' + String(4000000000 + created.length),
        mode: prepared.partnerBidding ? 'partner-bidding' : prepared.mode, floor: prepared.partnerBidding || prepared.mode !== 'manual' ? '' : prepared.floor,
        currency: prepared.partnerBidding || prepared.mode !== 'manual' ? '' : 'USD', verified: true };
      created.push(structuredClone(last)); events.push('submit:' + current.appId + ':' + prepared.name);
    },
    waitForUnitId: async () => { assert.ok(last); return last.unitId; },
    recoverCreatedId: () => last?.unitId,
    verify: async (identity, format, name, floor, mode, partner) => {
      assert.ok(last); active--; assert.equal(identity.appId, current.appId); assert.equal(last.name, name); assert.equal(last.format, format);
      events.push('verify:' + current.appId + ':' + name);
      if (hooks.failVerify) { hooks.failVerify = false; throw new Error('Saved config temporarily unavailable'); }
      assert.equal(last.partnerBidding, partner); assert.equal(last.floor, partner || mode !== 'manual' ? '' : floor); return structuredClone(last);
    },
    verifyById: async (identity, id) => {
      const actual = created.find(actual => actual.unitId === id); assert.ok(actual); assert.equal(actual.appId, identity.appId);
      events.push('recover:' + identity.appId + ':' + actual.name); return structuredClone(actual);
    },
  };
  const controllers: SerialController[] = [];
  const controller = () => {
    const controller = new SerialController(adapter); controllers.push(controller);
    controller.catalog = { publisherId, apps: structuredClone(apps), total: apps.length, complete: true };
    controller.panel = { update: () => {}, destroy: () => {}, getConfig: () => { throw new Error('Unused'); } } as WorkspacePanel;
    return controller;
  };
  t.after(() => { for (const controller of controllers) controller.release?.(); });
  return { dom, values, writes, adapter, hooks, created, events, navigated, controller, setCurrent: (value: Identity) => { current = value; } };
}
export async function settled(controller: SerialController) {
  const deadline = Date.now() + 5000;
  while (controller.pumping || controller.plan?.phase === 'running') { if (Date.now() > deadline) throw new Error('Serial controller did not settle: ' + controller.plan?.reason); await new Promise(resolve => setImmediate(resolve)); }
}
