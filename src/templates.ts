import { listPresets, savePreset, deletePreset } from './presets.ts';
import { normalizeGroups } from './serial-model.ts';
import type { CreationGroup } from './serial-model.ts';

export interface CreationTemplate { schema: 2; id: string; name: string; groups: CreationGroup[]; createdAt: string; updatedAt: string }
const convert = (preset: ReturnType<typeof savePreset>): CreationTemplate => ({ schema: 2, id: preset.id, name: preset.name,
  groups: normalizeGroups([{ ...preset.config, title: preset.name, presetId: preset.id }]), createdAt: preset.createdAt, updatedAt: preset.updatedAt });
export const listTemplates = (): CreationTemplate[] => listPresets().map(convert);
export function saveTemplate(name: string, values: CreationGroup[], id?: string): CreationTemplate {
  const groups = normalizeGroups(values);
  if (groups.length !== 1) throw new Error('单个预设只能保存一种广告配置；请使用预设组组合已有预设');
  return convert(savePreset(name, { ...groups[0], execution: 'single' }, id));
}
export const deleteTemplate = deletePreset;
