import type { AdFormat, Batch, FloorMode, Identity, Task } from './types.ts';
import { createBatch, normalizeDecimal } from './core.ts';
import { normalizePresetConfig } from './presets.ts';
import type { PresetConfig } from './presets.ts';

export interface AppTarget extends Identity { storeId?: string; platform?: string }
export interface AppCatalog { publisherId: string; apps: AppTarget[]; total: number; complete: boolean }
export type CreationGroup = Omit<PresetConfig, 'execution'> & { title?: string; presetId?: string };
export interface SerialRequest { name: string; floor: string; format: AdFormat; mode: FloorMode; partnerBidding: boolean }
export interface SerialConfig { apps: AppTarget[]; groups: CreationGroup[]; presetGroupId?: string }
export interface SerialPlan {
  schema: 2; id: string; publisherId: string; apps: AppTarget[]; groups: CreationGroup[];
  batches: { appId: string; id: string }[]; phase: 'paused' | 'running' | 'done';
  createdAt: string; startedAt: string; completedAt?: string; stoppedAt?: string;
  controllerId: string; cursor: number; reason: string;
  presetGroupId?: string;
  presetGroupName?: string;
}
export interface SerialAdapter {
  scanApplications(): Promise<AppCatalog>;
  readApplications(): AppCatalog;
  openApplication(target: Identity, from?: Identity): Promise<Identity>;
}
export const batchKey = (batch: Pick<Batch, 'id' | 'identity'>) => 'batch:' + batch.identity.publisherId + ':' + batch.identity.appId + ':' + batch.id;
export const taskSettings = (batch: Batch, task: Task): SerialRequest => ({
  name: task.name, floor: task.floor, format: task.format ?? batch.format,
  mode: task.mode ?? batch.mode ?? 'manual', partnerBidding: task.partnerBidding ?? batch.partnerBidding ?? false,
});
export function normalizeGroups(values: unknown): CreationGroup[] {
  if (!Array.isArray(values) || !values.length || values.length > 100) throw new Error('请添加至少一组创建任务');
  const groups = values.map(value => {
    const normalized = normalizePresetConfig({ ...(value as Record<string, unknown>), execution: 'single' });
    const { execution: _execution, ...group } = normalized;
    const title = (value as CreationGroup).title;
    const presetId = (value as CreationGroup).presetId;
    if (presetId !== undefined && (typeof presetId !== 'string' || !/^[\w-]{20,80}$/.test(presetId))) throw new Error('来源预设 ID 无效');
    return { ...group, ...(typeof title === 'string' && title.trim() ? { title: title.trim().slice(0, 60) } : {}), ...(presetId ? { presetId } : {}) };
  });
  if (groups.reduce((sum, group) => sum + group.rows.length, 0) > 1000) throw new Error('每个应用最多创建 1000 条任务');
  return groups;
}
export function flattenGroups(values: unknown): SerialRequest[] {
  return normalizeGroups(values).flatMap(group => group.rows.map(row => ({
    name: group.prefixEnabled ? group.prefix.trim() + normalizeDecimal(row.floor) : row.name,
    floor: !group.partnerBidding && group.mode === 'manual' ? normalizeDecimal(row.floor) : '',
    format: group.format, mode: group.partnerBidding ? 'disabled' : group.mode, partnerBidding: group.partnerBidding,
  })));
}
export function validateTargets(values: unknown): AppTarget[] {
  if (!Array.isArray(values) || !values.length || values.length > 1000) throw new Error('请选择至少一个应用');
  const apps: AppTarget[] = values.map(value => {
    const app = value as AppTarget;
    if (!app || typeof app.publisherId !== 'string' || !/^pub-\d{16}$/.test(app.publisherId)
      || typeof app.appId !== 'string' || !new RegExp('^ca-app-' + app.publisherId + '~\\d{10}$').test(app.appId)
      || typeof app.appName !== 'string' || !app.appName.trim() || app.appName !== app.appName.trim()) throw new Error('应用身份无效，请重新识别应用列表');
    return { publisherId: app.publisherId, appId: app.appId, appName: app.appName, currency: 'USD', evidence: [...(app.evidence ?? [])],
      ...(typeof app.storeId === 'string' ? { storeId: app.storeId } : {}), ...(typeof app.platform === 'string' ? { platform: app.platform } : {}) };
  });
  if (new Set(apps.map(app => app.publisherId)).size !== 1) throw new Error('同一任务只能包含同一发布商的应用');
  if (new Set(apps.map(app => app.appId)).size !== apps.length) throw new Error('应用列表有重复 App ID');
  return apps;
}
export function createSerialPlan(config: SerialConfig, controllerId: string, sourceUrl: string): { plan: SerialPlan; batches: Batch[] } {
  const apps = validateTargets(config.apps), groups = normalizeGroups(config.groups), requests = flattenGroups(groups);
  if (!requests.length) throw new Error('请添加至少一条广告单元任务');
  if (requests.length * apps.length > 20000) throw new Error('单个计划最多包含 20000 条创建任务');
  const now = new Date().toISOString(), id = crypto.randomUUID();
  const batches = apps.map(identity => {
    const [first] = requests;
    const batch = createBatch([{ name: first.name, floor: first.floor, line: 1, errors: [] }], identity, first.format, 1, 'single', sourceUrl, controllerId, first.mode, first.partnerBidding);
    const origins = groups.flatMap(group => group.rows.map(() => ({ presetId: group.presetId, presetName: group.title })));
    batch.tasks = requests.map((request, index) => {
      const checked = createBatch([{ name: request.name, floor: request.floor, line: index + 1, errors: [] }], identity, request.format, 1, 'single', sourceUrl, controllerId, request.mode, request.partnerBidding);
      return { ...checked.tasks[0], format: request.format, mode: request.mode, partnerBidding: request.partnerBidding,
        ...(origins[index].presetId ? { presetId: origins[index].presetId } : {}), ...(origins[index].presetName ? { presetName: origins[index].presetName } : {}) };
    });
    batch.mixed = new Set(requests.map(request => JSON.stringify([request.format, request.mode, request.partnerBidding]))).size > 1;
    batch.planId = id; batch.phase = 'paused'; batch.createdAt = now; batch.startedAt = now; batch.confirmedAt = now;
    return batch;
  });
  return { plan: { schema: 2, id, publisherId: apps[0].publisherId, apps, groups,
    batches: batches.map(batch => ({ appId: batch.identity.appId, id: batch.id })), phase: 'paused',
    createdAt: now, startedAt: now, controllerId, cursor: 0, reason: '', ...(config.presetGroupId ? { presetGroupId: config.presetGroupId } : {}) }, batches };
}
