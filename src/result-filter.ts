import type { AdFormat, Batch, Task } from './types.ts';
import { taskSettings } from './serial-model.ts';

export interface ResultFilter { appId?: string; presetGroupId?: string; format?: AdFormat; query?: string }
export function matchesResult(batch: Batch, task: Task, filter: ResultFilter = {}): boolean {
  const query = filter.query?.trim().toLowerCase();
  return (!filter.appId || batch.identity.appId === filter.appId)
    && (!filter.presetGroupId || (batch.presetGroupId ?? '__legacy__') === filter.presetGroupId)
    && (!filter.format || taskSettings(batch, task).format === filter.format)
    && (!query || [batch.identity.appName, batch.identity.appId, batch.presetGroupName ?? '', task.presetName ?? '', task.name, task.actual?.unitId ?? ''].join(' ').toLowerCase().includes(query));
}
export const filterResults = (batches: Batch[], filter: ResultFilter = {}): Batch[] => batches.map(batch => ({ ...batch, tasks: batch.tasks.filter(task => matchesResult(batch, task, filter)) }));
