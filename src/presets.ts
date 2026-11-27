import { normalizeDecimal, parseInput } from './core.ts';
import { FORMAT_ZH } from './types.ts';
import type { AdFormat, FloorMode } from './types.ts';
import { get, set, uuid, PREFIX } from './gm.ts';

export interface PresetConfig {
  format: AdFormat;
  mode: FloorMode;
  execution: 'paged' | 'single';
  partnerBidding: boolean;
  prefix: string;
  prefixEnabled: boolean;
  rows: { name: string; floor: string }[];
}
export interface CreationPreset {
  schema: 1; id: string; name: string; createdAt: string; updatedAt: string; config: PresetConfig;
}
const KEY = 'preset:';
const idValid = (id: string) => /^[\w-]{20,80}$/.test(id);
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('预设配置无效');
  return value as Record<string, unknown>;
};
const csvCell = (value: string) => '"' + value.replaceAll('"', '""') + '"';

export function normalizePresetConfig(value: unknown): PresetConfig {
  const data = object(value);
  if (typeof data.format !== 'string' || !Object.hasOwn(FORMAT_ZH, data.format)
    || !['manual', 'auto', 'disabled'].includes(String(data.mode))
    || !['paged', 'single'].includes(String(data.execution))
    || typeof data.partnerBidding !== 'boolean' || typeof data.prefixEnabled !== 'boolean'
    || typeof data.prefix !== 'string' || !Array.isArray(data.rows) || data.rows.length > 1000) throw new Error('预设配置无效');
  if (data.partnerBidding && data.format === 'rewarded-interstitial') throw new Error('插页式激励广告不支持合作平台出价');
  if (data.prefixEnabled && (data.partnerBidding || data.mode !== 'manual')) throw new Error('只有人工底价模式可以使用名称前缀');
  const rows = data.rows.map(value => {
    const row = object(value);
    if (typeof row.name !== 'string' || typeof row.floor !== 'string') throw new Error('预设清单无效');
    return { name: row.name, floor: row.floor };
  });
  const config: PresetConfig = {
    format: data.format as AdFormat, mode: data.mode as FloorMode, execution: data.execution as PresetConfig['execution'],
    partnerBidding: data.partnerBidding, prefix: data.prefix, prefixEnabled: data.prefixEnabled, rows,
  };
  if (rows.length) {
    const names: string[] = [];
    const text = rows.map((row, index) => {
      let name = row.name;
      if (config.prefixEnabled) {
        if (!config.prefix.trim()) throw new Error('请输入名称前缀');
        try { name = config.prefix.trim() + normalizeDecimal(row.floor); }
        catch { throw new Error(`第 ${index + 1} 行底价无效，请修正后保存预设`); }
      }
      names.push(name);
      return csvCell(name) + ',' + csvCell(config.partnerBidding ? '' : row.floor);
    }).join('\n');
    const errors = parseInput('广告位名称,底价USD\n' + text, { mode: config.partnerBidding ? 'disabled' : config.mode });
    const invalid = errors.find(row => row.errors.length);
    if (invalid) throw new Error(`第 ${invalid.line - 1} 行：${invalid.errors.join('；')}，请修正后保存预设`);
    if (config.prefixEnabled && new Set(names).size !== names.length) throw new Error('按底价生成的广告位名称重复，请修正后保存预设');
  }
  return config;
}

function readPreset(id: string): CreationPreset | undefined {
  if (!idValid(id)) return undefined;
  try {
    const saved = object(get<unknown>(KEY + id, undefined));
    if (saved.schema !== 1 || saved.id !== id || typeof saved.name !== 'string' || !saved.name.trim()
      || saved.name.length > 60 || typeof saved.createdAt !== 'string' || typeof saved.updatedAt !== 'string') return undefined;
    return { schema: 1, id, name: saved.name, createdAt: saved.createdAt, updatedAt: saved.updatedAt, config: normalizePresetConfig(saved.config) };
  } catch { return undefined; }
}
export function listPresets(): CreationPreset[] {
  return GM_listValues().filter(key => key.startsWith(PREFIX + KEY)).map(key => readPreset(key.slice((PREFIX + KEY).length)))
    .filter((value): value is CreationPreset => !!value).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name));
}
export function savePreset(name: string, config: PresetConfig, id?: string): CreationPreset {
  name = name.trim();
  if (!name || name.length > 60) throw new Error('预设名称应为 1～60 个字符');
  const previous = id ? readPreset(id) : undefined;
  if (id && !previous) throw new Error('所选预设已不存在，请重新选择');
  if (listPresets().some(preset => preset.name === name && preset.id !== id)) throw new Error('已有同名预设，请改名或使用“覆盖所选”');
  const now = new Date().toISOString();
  const preset: CreationPreset = {
    schema: 1, id: previous?.id ?? uuid(), name, createdAt: previous?.createdAt ?? now, updatedAt: now,
    config: normalizePresetConfig(config),
  };
  set(KEY + preset.id, preset);
  return structuredClone(preset);
}
export function deletePreset(id: string): void {
  if (!readPreset(id)) throw new Error('所选预设已不存在，请重新选择');
  const bindings = presetBindings(id);
  if (bindings.length) throw new Error('此预设已绑定预设组，不能删除：' + bindings.join('、') + '。请先从组中移除或删除对应预设组。');
  GM_deleteValue(PREFIX + KEY + id);
  if (get(KEY + id, undefined) !== undefined) throw new Error('删除预设未完成，请稍后重试');
}
export function presetBindings(id: string): string[] {
  return GM_listValues().filter(key => key.startsWith(PREFIX + 'preset-group:')).flatMap(key => {
    const group = get<{ name?: unknown; presetIds?: unknown } | undefined>(key.slice(PREFIX.length), undefined);
    return group && Array.isArray(group.presetIds) && group.presetIds.includes(id)
      ? [typeof group.name === 'string' ? group.name : '未命名预设组'] : [];
  });
}
