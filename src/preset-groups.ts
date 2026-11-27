import { get, set, PREFIX, uuid } from './gm.ts';
import { listPresets } from './presets.ts';
import { normalizeGroups } from './serial-model.ts';
import type { CreationGroup } from './serial-model.ts';

export interface PresetGroup { schema: 1; id: string; name: string; presetIds: string[]; createdAt: string; updatedAt: string }
const validId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{20,80}$/.test(id);
export function listPresetGroups(): PresetGroup[] {
  return GM_listValues().filter(key => key.startsWith(PREFIX + 'preset-group:')).flatMap(key => {
    const saved = get<PresetGroup | undefined>(key.slice(PREFIX.length), undefined);
    if (!saved || saved.schema !== 1 || !validId(saved.id) || key !== PREFIX + 'preset-group:' + saved.id
      || typeof saved.name !== 'string' || !saved.name.trim() || saved.name.length > 60 || !Array.isArray(saved.presetIds)
      || saved.presetIds.length < 2 || saved.presetIds.length > 100 || !saved.presetIds.every(validId)
      || new Set(saved.presetIds).size !== saved.presetIds.length || typeof saved.createdAt !== 'string' || typeof saved.updatedAt !== 'string') return [];
    return [{ schema: 1 as const, id: saved.id, name: saved.name, presetIds: [...saved.presetIds], createdAt: saved.createdAt, updatedAt: saved.updatedAt }];
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name));
}
export function resolvePresetGroup(id: string): { definition: PresetGroup; groups: CreationGroup[] } {
  const definition = listPresetGroups().find(item => item.id === id);
  if (!definition) throw new Error('所选预设组不存在');
  const presets = listPresets();
  const groups = definition.presetIds.map(presetId => {
    const preset = presets.find(item => item.id === presetId);
    if (!preset) throw new Error(`预设组「${definition.name}」包含已不存在的预设，请先修复此组`);
    return { ...preset.config, title: preset.name, presetId: preset.id };
  });
  return { definition, groups: normalizeGroups(groups) };
}
export function savePresetGroup(name: string, presetIds: string[], id?: string): PresetGroup {
  name = name.trim(); if (!name || name.length > 60) throw new Error('预设组名称应为 1～60 个字符');
  if (!Array.isArray(presetIds) || presetIds.length < 2 || presetIds.length > 100 || !presetIds.every(validId)
    || new Set(presetIds).size !== presetIds.length) throw new Error('预设组至少包含两个不同的已有预设');
  const presets = listPresets();
  if (presetIds.some(id => !presets.some(preset => preset.id === id))) throw new Error('只能将已有预设加入预设组，请先保存单个预设');
  const catalog = listPresetGroups(), previous = id ? catalog.find(item => item.id === id) : undefined;
  if (id && !previous) throw new Error('所选预设组已不存在');
  if (catalog.some(item => item.name === name && item.id !== id)) throw new Error('已有同名预设组');
  const now = new Date().toISOString();
  const saved: PresetGroup = { schema: 1, id: previous?.id ?? uuid(), name, presetIds: [...presetIds], createdAt: previous?.createdAt ?? now, updatedAt: now };
  set('preset-group:' + saved.id, saved); return structuredClone(saved);
}
export function deletePresetGroup(id: string): void {
  if (!listPresetGroups().some(item => item.id === id)) throw new Error('所选预设组不存在');
  GM_deleteValue(PREFIX + 'preset-group:' + id);
  if (get('preset-group:' + id, undefined) !== undefined) throw new Error('删除预设组未完成');
}
export async function catalogMutation<T>(run: () => T): Promise<T> {
  if (!navigator.locks) throw new Error('当前环境不支持配置互斥，无法安全修改预设');
  return navigator.locks.request('admob-preset-catalog', { mode: 'exclusive' }, run);
}
