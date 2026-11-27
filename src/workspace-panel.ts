import { FORMAT_ZH, MEDIA_DEFAULTS, MODE_ZH, STATUS_ZH } from './types.ts';
import type { AdFormat, Batch, FloorMode } from './types.ts';
import { flattenGroups, normalizeGroups, taskSettings } from './serial-model.ts';
import type { AppCatalog, AppTarget, CreationGroup, SerialConfig, SerialPlan } from './serial-model.ts';
import type { CreationTemplate } from './templates.ts';
import type { PresetGroup } from './preset-groups.ts';
import { normalizeDecimal } from './core.ts';
import { matchesResult } from './result-filter.ts';
import type { ResultFilter } from './result-filter.ts';

export interface WorkspaceState {
  catalog?: AppCatalog; selectCurrent?: boolean; plan?: SerialPlan; batches?: Batch[];
  templates?: CreationTemplate[]; notice?: string; busy?: boolean; readOnly?: boolean;
  presetGroups?: PresetGroup[];
  history?: { id: string; label: string }[]; viewedBatches?: Batch[]; restoreConfig?: SerialConfig;
}
export interface WorkspaceActions {
  identify(): Promise<void>; start(config: SerialConfig): Promise<void>; pause(): Promise<void>;
  resume(): Promise<void>; stop(): Promise<void>; verify(historyId?: string): Promise<void>; retry(): Promise<void>;
  recordId(batchId: string, taskId: string, unitId: string): Promise<void>;
  saveTemplate(name: string, groups: CreationGroup[], id?: string): Promise<CreationTemplate>;
  deleteTemplate(id: string): Promise<void>; viewHistory(id: string): Promise<void>; restoreHistory(id: string): Promise<void>;
  savePresetGroup(name: string, presetIds: string[], id?: string): Promise<PresetGroup>;
  deletePresetGroup(id: string): Promise<void>;
  enrichHistory(historyId?: string, filter?: ResultFilter): Promise<void>;
  export(filter: 'all' | 'success' | 'exceptions', historyId?: string, viewFilter?: ResultFilter): Promise<void>;
  copy(historyId?: string): Promise<void>; diagnostics(): Promise<void>;
}
export interface WorkspacePanel { update(patch: Partial<WorkspaceState>): void; destroy(): void; getConfig(): SerialConfig }
const style = `
:host{all:initial;font:13px/1.5 system-ui,"Microsoft YaHei",sans-serif;color:#1b2b40;color-scheme:light}*{box-sizing:border-box}button,input,select{font:inherit}button,input,select{border:1px solid #becbdb;border-radius:5px;background:white;padding:6px 8px;color:inherit;min-height:30px}button{cursor:pointer}button:hover:enabled{background:#eef4ff}button:disabled{opacity:.45;cursor:default}button.primary{background:#155db4;color:white}button.danger{color:#b42318}input[type=checkbox]{min-height:0;width:16px;height:16px;flex-shrink:0}input:disabled,select:disabled{background:#f1f4f8}h2,h3,p{margin:0}h2{font-size:15px}h3{font-size:13px}.shell{position:fixed;right:16px;top:64px;z-index:2147483647;width:min(800px,calc(100vw - 32px));max-height:calc(100vh - 80px);border:1px solid #bac9dc;border-radius:10px;background:white;box-shadow:0 8px 36px #12263f33;overflow:hidden}.head{display:flex;align-items:center;gap:10px;padding:10px 14px;background:#f1f6fc}.head h2{flex:1}.body{overflow:auto;max-height:calc(100vh - 130px)}.shell.collapsed{width:260px}.collapsed .body{display:none}section{padding:12px 14px;border-top:1px solid #e1e7ef}.actions{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-top:8px}.muted{font-size:12px;color:#526884}.notice{white-space:pre-wrap;background:#edf4ff;color:#244f84;padding:9px;border-radius:5px}.notice:empty{display:none}.feedback{position:sticky;top:0;z-index:2;background:white;padding:8px 14px}.app-list{max-height:190px;overflow:auto;margin-top:8px}.app{display:flex;gap:8px;align-items:flex-start;padding:6px;border-bottom:1px solid #e8edf4}.app small{display:block;color:#526884;font-size:11px;overflow-wrap:anywhere}.search{width:100%;margin-top:8px}.config{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px}.field{display:flex;flex-direction:column;gap:4px}.check{display:flex;align-items:center;gap:6px;margin-top:8px}.group{border:1px solid #cbd6e5;border-radius:7px;padding:10px;margin-top:10px}.group summary{cursor:pointer;font-weight:600}.group fieldset{border:0;padding:0;margin:0}.group fieldset:disabled{opacity:.7}.scroll{overflow:auto;max-height:280px;margin-top:8px}table{border-collapse:collapse;width:100%;font-size:12px}td,th{border:1px solid #d9e1eb;padding:5px;overflow-wrap:anywhere}th{background:#f1f5fa;position:sticky;top:0}td input{width:100%;min-width:100px}.input-table td:first-child{width:35px}.input-table td:last-child{width:52px}.error{color:#a52b1d;white-space:pre-wrap}.result-table{min-width:900px}.result-table td:nth-child(7){font-family:Consolas,monospace;min-width:210px}.result-table input{min-width:210px}.result-table .good{color:#17633d}.result-table .bad{color:#a52b1d}.meta{margin:7px 0;color:#526884;font-size:12px}.footer{padding:8px 14px;color:#526884;font-size:11px}dialog{width:min(850px,calc(100vw - 32px));max-height:calc(100vh - 48px);padding:18px;border:1px solid #bac9dc;border-radius:9px;color:inherit}dialog::backdrop{background:#12263f80}dialog .scroll{max-height:42vh}.log{white-space:pre-wrap;font-size:11px;max-height:180px;overflow:auto;background:#f5f7fa;padding:8px}select{max-width:100%}.preset-select{flex:1;min-width:180px}@media(max-width:600px){.shell{right:8px;top:40px;width:calc(100vw - 16px);max-height:calc(100vh - 50px)}.body{max-height:calc(100vh - 100px)}.config{grid-template-columns:1fr}}
`;
const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] => {
  const element = document.createElement(tag); if (text !== undefined) element.textContent = text; if (cls) element.className = cls; return element;
};
const option = (value: string, text: string) => { const element = node('option', text); element.value = value; return element; };
const defaultGroup = (): CreationGroup => ({ format: 'interstitial', mode: 'manual', partnerBidding: false, prefix: '', prefixEnabled: false, rows: [] });

export function mountWorkspace(actions: WorkspaceActions): WorkspacePanel {
  if (document.getElementById('abc-panel-host')) throw new Error('面板已存在');
  const host = node('div'); host.id = 'abc-panel-host'; const root = host.attachShadow({ mode: 'open' }); root.append(node('style', style));
  const shell = node('aside', undefined, 'shell'); shell.setAttribute('aria-label', 'AdMob 批量创建广告位');
  const head = node('header', undefined, 'head'); head.append(node('h2', 'AdMob Batch Creator'));
  const collapse = node('button', '收起'); collapse.setAttribute('aria-expanded', 'true'); collapse.onclick = () => {
    const hidden = shell.classList.toggle('collapsed'); collapse.textContent = hidden ? '展开' : '收起'; collapse.setAttribute('aria-expanded', String(!hidden));
  }; head.append(collapse); shell.append(head);
  const body = node('div', undefined, 'body'); shell.append(body); root.append(shell); document.documentElement.append(host);
  let state: WorkspaceState = {}, localBusy = false, groups: CreationGroup[] = [defaultGroup()], selected: string[] = [], publisher = '';
  let confirmed: SerialConfig | undefined, appFilter = '', configWasRestored = '';
  let activePresetGroupId = '', groupDraftIds: string[] = [], singleDraft: CreationGroup[] = groups;
  const controls: HTMLButtonElement[] = [];
  const locked = () => !!state.plan && state.plan.phase !== 'done';
  const busy = () => localBusy || !!state.busy;
  const blocked = () => busy() || locked() || !!state.readOnly || !!confirmed;
  const canEdit = () => !locked() && !state.readOnly && !confirmed;
  const feedback = node('div', undefined, 'feedback'), notice = node('div', '', 'notice'); notice.setAttribute('role', 'status'); notice.setAttribute('aria-live', 'polite'); feedback.append(notice); body.append(feedback);
  const section = (title: string) => { const element = node('section'); element.append(node('h3', title)); body.append(element); return element; };
  async function invoke(run: () => Promise<void>) {
    if (busy()) return; localBusy = true; updateControls();
    try { await run(); } catch (error) { notice.textContent = (error as Error).message; }
    finally { localBusy = false; updateControls(); }
  }
  const button = (text: string, action: string, run: () => Promise<void>, cls?: string) => {
    const element = node('button', text, cls); element.type = 'button'; element.dataset.action = action; controls.push(element);
    element.onclick = () => { if (!element.disabled) void invoke(run); }; return element;
  };
  const field = (text: string, control: HTMLElement) => { const label = node('label', undefined, 'field'); label.append(node('span', text), control); return label; };

  const appsSection = section('目标应用'), publisherText = node('p', '', 'meta'), selectionText = node('p', '', 'muted');
  const search = node('input'); search.type = 'search'; search.className = 'search'; search.placeholder = '按应用名称、包名或 App ID 筛选'; search.setAttribute('aria-label', '筛选目标应用');
  search.oninput = () => { appFilter = search.value.trim().toLowerCase(); renderApps(); };
  const appList = node('div', undefined, 'app-list');
  const appActions = node('div', undefined, 'actions');
  appActions.append(button('重新识别应用', 'identify', actions.identify), button('全选识别应用', 'apps-all', async () => {
    if (!canEdit()) return; selected = (state.catalog?.apps ?? []).map(app => app.appId); renderApps(); updateControls();
  }), button('清空选择', 'apps-clear', async () => { if (!canEdit()) return; selected = []; renderApps(); updateControls(); }));
  appsSection.append(publisherText, search, appList, appActions, selectionText);

  const groupSection = section('预设组'), groupSelect = node('select'); groupSelect.setAttribute('aria-label', '预设组');
  const groupName = node('input'); groupName.maxLength = 60; groupName.setAttribute('aria-label', '预设组名称'); groupName.placeholder = '给多个已有预设的组合命名';
  const groupPresetSelect = node('select'); groupPresetSelect.setAttribute('aria-label', '加入预设组的预设');
  const members = node('ol'), groupSource = node('p', '', 'meta'), groupActions = node('div', undefined, 'actions');
  groupSelect.onchange = () => {
    const saved = state.presetGroups?.find(item => item.id === groupSelect.value);
    groupName.value = saved?.name ?? ''; groupDraftIds = [...(saved?.presetIds ?? [])]; renderMembers(); updateControls();
  };
  groupName.oninput = updateControls; groupPresetSelect.onchange = updateControls;
  groupActions.append(
    button('新建预设组', 'group-new', async () => { if (!canEdit()) return; groupSelect.value = ''; groupName.value = ''; groupDraftIds = []; renderMembers(); updateControls(); }),
    button('加入组', 'group-add-preset', async () => {
      if (!canEdit()) return; const id = groupPresetSelect.value;
      if (!state.templates?.some(item => item.id === id)) throw new Error('请先选择已有预设');
      if (groupDraftIds.includes(id)) throw new Error('该预设已经在组内');
      groupDraftIds.push(id); renderMembers(); updateControls();
    }),
    button('保存预设组', 'group-save', async () => {
      if (!canEdit()) return;
      const saved = await actions.savePresetGroup(groupName.value, groupDraftIds, groupSelect.value || undefined);
      groupSelect.value = saved.id; groupName.value = saved.name; groupDraftIds = [...saved.presetIds]; renderMembers();
      if (activePresetGroupId === saved.id) { groups = resolveGroup(saved.id); renderGroups(); }
      notice.textContent = `已保存预设组「${saved.name}」`;
    }),
    button('使用预设组', 'group-use', async () => {
      if (!canEdit()) return; const definition = state.presetGroups?.find(item => item.id === groupSelect.value);
      if (!definition) throw new Error('请先保存或选择预设组');
      if (!activePresetGroupId) singleDraft = structuredClone(groups);
      groups = resolveGroup(definition.id); activePresetGroupId = definition.id; renderGroups(); updateControls();
      notice.textContent = `已选择预设组「${definition.name}」，按组内预设顺序执行。`;
    }),
    button('删除预设组', 'group-delete', async () => {
      if (!canEdit()) return; const id = groupSelect.value; await actions.deletePresetGroup(id);
      if (activePresetGroupId === id) { activePresetGroupId = ''; groups = singleDraft; renderGroups(); }
      groupName.value = ''; groupDraftIds = []; renderMembers(); notice.textContent = '预设组已删除，组内预设已保留';
    }),
  );
  groupSection.append(field('已保存的预设组', groupSelect), field('预设组名称', groupName), field('选择已有预设', groupPresetSelect), members, groupActions,
    node('p', '预设组只引用已有预设并保存顺序；被组引用的预设不可删除。', 'muted'), groupSource);

  const presets = section('创建预设'), presetSelect = node('select'); presetSelect.className = 'preset-select'; presetSelect.setAttribute('aria-label', '创建预设');
  const presetName = node('input'); presetName.maxLength = 60; presetName.placeholder = '给这一套组合任务命名'; presetName.setAttribute('aria-label', '预设名称');
  const bindingText = node('p', '', 'muted');
  presetSelect.onchange = () => { presetName.value = state.templates?.find(item => item.id === presetSelect.value)?.name ?? ''; updateControls(); };
  presetName.oninput = updateControls;
  const load = () => async () => {
    if (!canEdit()) return; const preset = state.templates?.find(item => item.id === presetSelect.value);
    if (!preset) throw new Error('请先选择预设');
    const incoming = normalizeGroups(preset.groups);
    groups = structuredClone(incoming); activePresetGroupId = ''; singleDraft = groups;
    if (!groups.length) groups = [defaultGroup()]; renderGroups(); updateControls();
    notice.textContent = `已载入预设「${preset.name}」，请选择目标应用并核对清单。`;
  };
  const presetActions = node('div', undefined, 'actions'); presetActions.append(
    button('载入预设', 'preset-load', load()),
    button('保存为新预设', 'preset-save', async () => {
      if (!canEdit() || activePresetGroupId) return; const saved = await actions.saveTemplate(presetName.value, groups); presetSelect.value = saved.id; presetName.value = saved.name; notice.textContent = `已保存预设「${saved.name}」`;
    }),
    button('覆盖所选', 'preset-overwrite', async () => {
      if (!canEdit() || activePresetGroupId) return; const saved = await actions.saveTemplate(presetName.value, groups, presetSelect.value); presetSelect.value = saved.id; notice.textContent = `已保存预设「${saved.name}」`;
    }),
    button('删除预设', 'preset-delete', async () => { if (!canEdit()) return; await actions.deleteTemplate(presetSelect.value); presetName.value = ''; notice.textContent = '预设已删除'; }),
  );
  presets.append(field('已保存的预设', presetSelect), field('预设名称', presetName), presetActions, bindingText);

  const editor = section('预设内容'), groupList = node('div'), editorSummary = node('p', '', 'meta'), editorError = node('p', '', 'error');
  editor.append(groupList, editorSummary, editorError);
  const singleMode = button('编辑单个预设', 'single-edit', async () => { if (!canEdit()) return; activePresetGroupId = ''; groups = structuredClone(singleDraft); renderGroups(); updateControls(); });
  groupSection.append(singleMode);

  const runSection = section('执行任务'), runActions = node('div', undefined, 'actions');
  const start = button('开始创建', 'start', async () => openPreview(), 'primary');
  const pause = button('暂停', 'pause', actions.pause), resume = button('继续', 'resume', actions.resume);
  const stop = button('停止', 'stop', actions.stop, 'danger'), verify = button('核验待确认结果', 'verify', () => actions.verify(historyValue())), retry = button('重试明确失败项', 'retry', actions.retry);
  runActions.append(start, pause, resume, stop, verify, retry); runSection.append(node('p', '按所选应用顺序逐个执行，每个应用完成全部任务后再进入下一个。', 'muted'), runActions);

  const results = section('执行结果与历史'), history = node('select'); history.setAttribute('aria-label', '任务历史'); history.multiple = true; history.size = 4; history.style.width = '100%';
  history.onchange = () => { resultPage = 0; void invoke(() => actions.viewHistory(historyValue())); };
  const restore = button('恢复所选任务', 'history-restore', async () => { await actions.restoreHistory(historyValue()); for (const item of history.options) item.selected = item.value === ''; await actions.viewHistory(''); renderResults(); });
  const enrich = button('补充/复核历史信息', 'history-enrich', () => actions.enrichHistory(historyValue(), currentResultFilter()));
  const resultFilters = node('div', undefined, 'actions'), resultApp = node('select'), resultGroup = node('select'), resultFormat = node('select'), resultQuery = node('input');
  resultApp.setAttribute('aria-label', '按应用筛选结果'); resultGroup.setAttribute('aria-label', '按预设组筛选结果'); resultFormat.setAttribute('aria-label', '按广告类型筛选结果'); resultQuery.setAttribute('aria-label', '搜索历史名称或 ID'); resultQuery.placeholder = '搜索广告位名称或 ID';
  resultFormat.append(option('', '所有广告类型'), ...(Object.keys(FORMAT_ZH) as AdFormat[]).map(format => option(format, FORMAT_ZH[format])));
  for (const control of [resultApp, resultGroup, resultFormat]) control.onchange = () => { resultPage = 0; renderResults(); };
  resultQuery.oninput = () => { resultPage = 0; renderResults(); }; resultFilters.append(resultApp, resultGroup, resultFormat, resultQuery);
  let resultPage = 0; const resultPageSize = 100;
  const meta = node('p', '', 'meta'), appProgress = node('div', '', 'meta'), resultScroll = node('div', undefined, 'scroll');
  const table = node('table', undefined, 'result-table'), thead = node('thead'), header = node('tr');
  for (const title of ['应用名称 / AdMob App ID', '预设组 / 批次', '来源预设', '广告位名称', '广告类型', '是否竞价', '请求底价设置', '实际底价设置', '状态', '广告位 ID', '原因 / 信息补充']) header.append(node('th', title));
  thead.append(header); const tbody = node('tbody'); table.append(thead, tbody); resultScroll.append(table);
  const exportActions = node('div', undefined, 'actions');
  for (const [filter, label] of [['all', '导出全部'], ['success', '导出成功'], ['exceptions', '导出异常']] as const) exportActions.append(button(label, 'export-' + filter, () => actions.export(filter, historyValue(), currentResultFilter())));
  exportActions.append(button('一键复制全部（五列）', 'copy', () => actions.copy(historyValue())), button('导出脱敏诊断', 'diagnostics', actions.diagnostics));
  const pagination = node('div', undefined, 'actions'), pageInfo = node('span');
  const previousPage = node('button', '上一页结果'), nextPage = node('button', '下一页结果'); previousPage.type = nextPage.type = 'button';
  previousPage.onclick = () => { resultPage = Math.max(0, resultPage - 1); renderResults(); }; nextPage.onclick = () => { resultPage++; renderResults(); }; pagination.append(previousPage, pageInfo, nextPage);
  const logs = node('details'); logs.append(node('summary', '查看执行日志')); const log = node('pre', '', 'log'); logs.append(log);
  results.append(node('p', '历史可多选计划或批次，重复引用的同一批次只显示一次。', 'muted'), history, restore, enrich, meta, appProgress, resultFilters, resultScroll, pagination, exportActions, logs);
  body.append(node('div', '任务和预设保存在当前浏览器配置。停止会保留已有广告单元及提交记录。', 'footer'));

  const preview = node('dialog'); preview.setAttribute('aria-label', '创建预览');
  const previewSummary = node('p', '', 'meta'), previewApps = node('div', '', 'meta'), previewScroll = node('div', undefined, 'scroll');
  const previewTable = node('table'), previewHead = node('thead'), previewHeader = node('tr');
  for (const text of ['广告位名称', '广告格式', '广告类型', '频次上限', '底价', '合作平台出价']) previewHeader.append(node('th', text));
  previewHead.append(previewHeader); const previewBody = node('tbody'); previewTable.append(previewHead, previewBody); previewScroll.append(previewTable);
  const closePreview = () => { confirmed = undefined; if (preview.open) { if (typeof preview.close === 'function') preview.close(); else preview.removeAttribute('open'); } updateControls(); };
  preview.addEventListener('cancel', event => { event.preventDefault(); closePreview(); });
  const confirm = button('确认创建', 'confirm-create', async () => {
    if (!confirmed || locked() || state.readOnly) return;
    const snapshot = structuredClone(confirmed), current = getConfig();
    if (JSON.stringify(snapshot) !== JSON.stringify(current)) { closePreview(); throw new Error('应用或任务配置发生变化，请重新预览'); }
    closePreview(); await actions.start(snapshot);
  }, 'primary');
  const previewActions = node('div', undefined, 'actions'); previewActions.append(button('取消', 'cancel-preview', async () => closePreview()), confirm);
  preview.append(node('h3', '创建预览'), previewSummary, previewApps, previewScroll, previewActions); root.append(preview);

  function getConfig(): SerialConfig {
    const apps = selected.map(id => state.catalog?.apps.find(app => app.appId === id)).filter((app): app is AppTarget => !!app);
    return { apps: structuredClone(apps), groups: structuredClone(normalizeGroups(groups)), ...(activePresetGroupId ? { presetGroupId: activePresetGroupId } : {}) };
  }
  function openPreview() {
    if (locked() || state.readOnly) return;
    const config = getConfig(), requests = flattenGroups(config.groups);
    if (!config.apps.length || !requests.length) throw new Error('请选择应用并填写任务');
    confirmed = structuredClone(config);
    previewSummary.textContent = `${config.apps.length} 个应用 × 每个应用 ${requests.length} 条 = 共 ${config.apps.length * requests.length} 条创建任务`;
    previewApps.replaceChildren(...config.apps.map((app, i) => node('p', `${i + 1}. ${app.appName} · ${app.storeId || app.platform || ''} · ${app.appId}`)));
    previewBody.replaceChildren(...requests.map(request => {
      const row = node('tr'), media = request.partnerBidding ? '不适用' : MEDIA_DEFAULTS[request.format].join(' + ');
      const frequency = request.partnerBidding || ['banner', 'native'].includes(request.format) ? '不适用' : '已停用';
      const floor = request.partnerBidding ? '不适用' : request.mode === 'manual' ? request.floor + ' USD / 千次' : MODE_ZH[request.mode];
      for (const value of [request.name, FORMAT_ZH[request.format], media, frequency, floor, request.partnerBidding ? '已勾选' : '未勾选']) row.append(node('td', value));
      return row;
    }));
    if (typeof preview.showModal === 'function') preview.showModal(); else preview.setAttribute('open', ''); updateControls();
  }
  function renderApps() {
    const catalog = state.catalog;
    publisherText.textContent = catalog ? `发布商 ${catalog.publisherId} · 已识别 ${catalog.apps.length}/${catalog.total} 个应用${catalog.complete ? '' : '（当前页）'}` : '请打开所有应用页或目标应用，识别后选择应用。';
    appList.replaceChildren();
    for (const app of catalog?.apps ?? []) {
      if (appFilter && ![app.appName, app.appId, app.storeId ?? '', app.platform ?? ''].join(' ').toLowerCase().includes(appFilter)) continue;
      const label = node('label', undefined, 'app'), check = node('input'); check.type = 'checkbox'; check.checked = selected.includes(app.appId); check.disabled = blocked();
      check.setAttribute('aria-label', `选择应用 ${app.appName} ${app.appId}`); check.dataset.appId = app.appId;
      check.onchange = () => { if (blocked()) return; selected = check.checked ? [...selected, app.appId] : selected.filter(id => id !== app.appId); updateControls(); };
      const text = node('span', app.appName); text.append(node('small', [app.platform, app.storeId, app.appId].filter(Boolean).join(' · '))); label.append(check, text); appList.append(label);
    }
    selectionText.textContent = `已选择 ${selected.length} 个应用。按选择顺序执行。`;
  }
  function renderGroups() {
    editor.hidden = !!activePresetGroupId;
    const definition = state.presetGroups?.find(item => item.id === activePresetGroupId);
    groupSource.textContent = activePresetGroupId ? `当前任务使用预设组「${definition?.name ?? '已确认的预设组'}」：${groups.map(group => `${group.title ?? FORMAT_ZH[group.format]} ${group.rows.length} 条`).join(' → ')}` : '';
    groupList.replaceChildren();
    groups.forEach((group, groupIndex) => {
      const number = groupIndex + 1, card = node('details', undefined, 'group'); card.open = true;
      card.append(node('summary', `${group.title || FORMAT_ZH[group.format]} · ${group.rows.length} 条`));
      const content = node('fieldset'); content.dataset.editor = ''; content.disabled = blocked(); card.append(content);
      const config = node('div', undefined, 'config'), format = node('select'), mode = node('select');
      format.setAttribute('aria-label', `第 ${number} 组广告格式`); mode.setAttribute('aria-label', `第 ${number} 组底价模式`);
      for (const key of Object.keys(FORMAT_ZH) as AdFormat[]) format.append(option(key, FORMAT_ZH[key])); format.value = group.format;
      for (const key of ['manual', 'auto', 'disabled'] as FloorMode[]) mode.append(option(key, MODE_ZH[key])); mode.value = group.mode;
      const partner = node('input'); partner.type = 'checkbox'; partner.checked = group.partnerBidding; partner.setAttribute('aria-label', `第 ${number} 组合作平台出价`);
      partner.disabled = group.format === 'rewarded-interstitial'; mode.disabled = group.partnerBidding || group.prefixEnabled;
      const prefixEnabled = node('input'); prefixEnabled.type = 'checkbox'; prefixEnabled.checked = group.prefixEnabled; prefixEnabled.setAttribute('aria-label', `第 ${number} 组批量应用前缀`);
      const prefix = node('input'); prefix.value = group.prefix; prefix.setAttribute('aria-label', `第 ${number} 组名称前缀`);
      prefixEnabled.disabled = prefix.disabled = group.partnerBidding || group.mode !== 'manual';
      format.onchange = () => { group.format = format.value as AdFormat; if (group.format === 'rewarded-interstitial') group.partnerBidding = false; renderGroups(); updateControls(); };
      mode.onchange = () => { group.mode = mode.value as FloorMode; if (group.mode !== 'manual') group.prefixEnabled = false; renderGroups(); updateControls(); };
      partner.onchange = () => { group.partnerBidding = partner.checked; if (partner.checked) group.prefixEnabled = false; renderGroups(); updateControls(); };
      prefixEnabled.onchange = () => { group.prefixEnabled = prefixEnabled.checked; renderGroups(); updateControls(); };
      const partnerLabel = node('label', undefined, 'check'); partnerLabel.append(partner, node('span', '合作平台出价'));
      const prefixLabel = node('label', undefined, 'check'); prefixLabel.append(prefixEnabled, node('span', '按底价自动命名'));
      config.append(field('广告格式', format), field('底价模式', mode), partnerLabel, prefixLabel, field('名称前缀', prefix)); content.append(config);
      const scroll = node('div', undefined, 'scroll'), inputTable = node('table', undefined, 'input-table'), inputHead = node('thead'), inputHeader = node('tr');
      for (const title of ['行', '广告位名称', '底价 USD/千次', '操作']) inputHeader.append(node('th', title)); inputHead.append(inputHeader); const inputBody = node('tbody'); inputTable.append(inputHead, inputBody); scroll.append(inputTable); content.append(scroll);
      const generated: { input: HTMLInputElement; index: number }[] = [];
      const updateNames = () => { for (const { input, index } of generated) { let floor = group.rows[index].floor; try { floor = normalizeDecimal(floor); } catch { /* Keep partial input editable. */ } input.value = group.prefixEnabled ? group.prefix.trim() + floor : group.rows[index].name; } };
      group.rows.forEach((row, rowIndex) => {
        const tr = node('tr'), name = node('input'), floor = node('input'); name.value = row.name; floor.value = row.floor;
        name.readOnly = group.prefixEnabled; name.setAttribute('aria-label', `第 ${number} 组第 ${rowIndex + 1} 行广告位名称`); floor.setAttribute('aria-label', `第 ${number} 组第 ${rowIndex + 1} 行底价 USD`);
        floor.disabled = group.partnerBidding || group.mode !== 'manual'; generated.push({ input: name, index: rowIndex });
        name.oninput = () => { row.name = name.value; updateControls(); }; floor.oninput = () => { row.floor = floor.value; updateNames(); updateControls(); };
        const nameCell = node('td'), floorCell = node('td'), removeCell = node('td'); nameCell.append(name); floorCell.append(floor);
        const remove = node('button', '删除'); remove.type = 'button'; remove.setAttribute('aria-label', `删除第 ${number} 组第 ${rowIndex + 1} 行`);
        remove.onclick = () => { if (blocked()) return; group.rows.splice(rowIndex, 1); renderGroups(); updateControls(); }; removeCell.append(remove);
        tr.append(node('td', String(rowIndex + 1)), nameCell, floorCell, removeCell); inputBody.append(tr);
      });
      updateNames(); prefix.oninput = () => { group.prefix = prefix.value; updateNames(); updateControls(); };
      const actionsRow = node('div', undefined, 'actions');
      const localButton = (text: string, run: () => void) => { const element = node('button', text); element.type = 'button'; element.onclick = () => { if (blocked()) return; run(); renderGroups(); updateControls(); }; return element; };
      actionsRow.append(localButton('增加一行', () => group.rows.push({ name: '', floor: '' })));
      content.append(actionsRow); groupList.append(card);
    });
  }
  function renderResults() {
    const viewing = historyValue(), batches = viewing ? state.viewedBatches ?? [] : state.batches ?? [], allTasks = batches.flatMap(batch => batch.tasks.map(task => ({ batch, task })));
    const appChoice = resultApp.value, groupChoice = resultGroup.value;
    const appOptions = [...new Map(batches.map(batch => [batch.identity.appId, batch.identity])).values()];
    resultApp.replaceChildren(option('', '所有应用'), ...appOptions.map(app => option(app.appId, app.appName + ' · ' + app.appId)));
    resultApp.value = appOptions.some(app => app.appId === appChoice) ? appChoice : '';
    const groupOptions = [...new Map(batches.map(batch => [batch.presetGroupId ?? '__legacy__', batch.presetGroupName ?? '未关联预设组'])).entries()];
    resultGroup.replaceChildren(option('', '所有预设组'), ...groupOptions.map(([id, name]) => option(id, name))); resultGroup.value = groupOptions.some(([id]) => id === groupChoice) ? groupChoice : '';
    const tasks = allTasks.filter(({ batch, task }) => matchesResult(batch, task, currentResultFilter()));
    const success = tasks.filter(({ task }) => task.status === 'success' || task.status === 'exists').length;
    const phase = state.plan?.phase === 'running' ? '执行中' : state.plan?.phase === 'paused' ? '已暂停' : state.plan?.stoppedAt ? '已停止' : '已结束';
    meta.textContent = allTasks.length ? `${viewing ? '历史任务' : phase} · 筛选结果 ${success}/${tasks.length} 成功 · 共 ${allTasks.length} 条${state.plan && !viewing ? ' · 计划 ' + state.plan.id : ''}` : '暂无任务结果';
    appProgress.replaceChildren(...batches.map(batch => node('p', `${batch.identity.appName}：${batch.tasks.filter(task => ['success', 'exists'].includes(task.status)).length}/${batch.tasks.length} 成功`)));
    resultPage = Math.min(resultPage, Math.max(0, Math.ceil(tasks.length / resultPageSize) - 1));
    previousPage.disabled = resultPage === 0; nextPage.disabled = (resultPage + 1) * resultPageSize >= tasks.length;
    pageInfo.textContent = tasks.length ? `${resultPage * resultPageSize + 1}–${Math.min(tasks.length, (resultPage + 1) * resultPageSize)} / ${tasks.length}` : '0 条';
    tbody.replaceChildren(...tasks.slice(resultPage * resultPageSize, (resultPage + 1) * resultPageSize).map(({ batch, task }) => {
      const request = taskSettings(batch, task), tr = node('tr');
      const requested = request.partnerBidding ? '不适用（竞价）' : request.mode === 'manual' ? '人工底价 · ' + request.floor + ' USD / 千次' : MODE_ZH[request.mode];
      const actual = task.actual, saved = !actual?.mode ? '未读取' : actual.mode === 'partner-bidding' ? '不适用（竞价）' : actual.mode === 'manual' ? `人工底价 · ${actual.floor ?? '未知金额'} ${actual.currency ?? '未知币种'} / 千次` : MODE_ZH[actual.mode as FloorMode] ?? '未知模式';
      const status = node('td', STATUS_ZH[task.status], ['success', 'exists'].includes(task.status) ? 'good' : ['failed', 'uncertain', 'created-unverified'].includes(task.status) ? 'bad' : '');
      const idCell = node('td', task.actual?.unitId || '—');
      if ((viewing ? state.plan?.phase !== 'running' : state.plan?.phase === 'paused') && task.intentAt && !task.actual?.unitId && ['uncertain', 'created-unverified', 'submitting', 'verifying'].includes(task.status)) {
        const input = node('input'); input.dataset.observedId = batch.identity.publisherId; input.setAttribute('aria-label', `${batch.identity.appName} ${task.name} 已观察到的广告位 ID`); input.placeholder = '成功说明中的广告位 ID';
        const record = node('button', '记录 ID 并核验'); record.type = 'button'; record.dataset.action = 'record-observed-id'; record.disabled = true;
        input.oninput = updateControls;
        record.onclick = () => { if (!record.disabled) void invoke(() => actions.recordId(batch.id, task.id, input.value.trim())); }; idCell.append(input, record);
      }
      const appCell = node('td', batch.identity.appName); appCell.append(node('p', batch.identity.appId, 'muted'));
      const groupCell = node('td', batch.presetGroupName ?? '未关联预设组'); groupCell.append(node('p', batch.id, 'muted'));
      const bidding = node('td', request.partnerBidding ? '是' : '否'); bidding.append(node('p', '实际：' + (actual?.partnerBidding === undefined ? '未读取' : actual.partnerBidding ? '是' : '否'), 'muted'));
      tr.append(appCell, groupCell, node('td', task.presetName ?? '未记录'), node('td', task.name), node('td', FORMAT_ZH[request.format] ?? '未知'), bidding, node('td', requested), node('td', saved), status, idCell, node('td', [task.reason, task.historyCheckError, task.historyCheckedAt ? '信息核对：' + new Date(task.historyCheckedAt).toLocaleString() : ''].filter(Boolean).join('\n'))); return tr;
    }));
    log.textContent = tasks.flatMap(({ batch, task }) => task.logs.map(entry => `${entry.at} [${batch.identity.appName} / ${task.name}] ${STATUS_ZH[entry.step as keyof typeof STATUS_ZH] ?? entry.step} ${entry.message}`)).slice(-200).join('\n');
  }
  function historyValue(): string { return [...history.selectedOptions].map(option => option.value).filter(Boolean).join('|'); }
  function currentResultFilter(): ResultFilter { return { appId: resultApp.value || undefined, presetGroupId: resultGroup.value || undefined, format: resultFormat.value as AdFormat || undefined, query: resultQuery.value.trim() || undefined }; }
  function updateControls() {
    const isBlocked = blocked(); let error = '', count = 0;
    try { count = flattenGroups(groups).length; } catch (reason) { error = (reason as Error).message; }
    editorError.textContent = error; editorSummary.textContent = `${groups.length} 组 · 每个应用 ${count} 条 · 总计 ${count * selected.length} 条`;
    selectionText.textContent = `已选择 ${selected.length} 个应用。按选择顺序执行。`;
    for (const element of controls) element.disabled = busy();
    for (const element of [presetSelect, presetName, search]) element.disabled = isBlocked;
    for (const element of groupList.querySelectorAll<HTMLFieldSetElement>('fieldset')) element.disabled = isBlocked;
    for (const element of appList.querySelectorAll<HTMLInputElement>('input')) element.disabled = isBlocked;
    start.disabled = isBlocked || !!historyValue() || !!error || !count || !selected.length;
    for (const action of ['apps-all', 'apps-clear', 'preset-load', 'preset-save', 'preset-overwrite', 'preset-delete']) {
      const element = controls.find(button => button.dataset.action === action)!; element.disabled = isBlocked;
      if (action.startsWith('preset-') && !['preset-save'].includes(action)) element.disabled ||= !presetSelect.value;
      if (['preset-save', 'preset-overwrite'].includes(action)) element.disabled ||= !presetName.value.trim() || !!error;
      if (['preset-save', 'preset-overwrite'].includes(action)) element.disabled ||= !!activePresetGroupId;
    }
    const bindings = (state.presetGroups ?? []).filter(group => group.presetIds.includes(presetSelect.value)).map(group => group.name);
    const deletePresetButton = controls.find(button => button.dataset.action === 'preset-delete')!;
    deletePresetButton.disabled ||= bindings.length > 0; deletePresetButton.title = bindings.length ? '被预设组引用：' + bindings.join('、') : '';
    bindingText.textContent = bindings.length ? '已绑定预设组：' + bindings.join('、') + '。此预设不能删除。' : '';
    for (const element of [groupSelect, groupName, groupPresetSelect]) element.disabled = isBlocked;
    for (const element of members.querySelectorAll<HTMLButtonElement>('button')) element.disabled = isBlocked;
    for (const action of ['group-new', 'group-add-preset', 'group-save', 'group-use', 'group-delete', 'single-edit']) {
      const element = controls.find(button => button.dataset.action === action)!; element.disabled = isBlocked;
      if (['group-use', 'group-delete'].includes(action)) element.disabled ||= !groupSelect.value;
      if (action === 'group-add-preset') element.disabled ||= !groupPresetSelect.value;
      if (action === 'group-save') element.disabled ||= !groupName.value.trim() || groupDraftIds.length < 2;
      if (action === 'single-edit') element.disabled ||= !activePresetGroupId;
    }
    pause.disabled ||= state.readOnly || state.plan?.phase !== 'running';
    const unresolved = (state.batches ?? []).some(batch => batch.tasks.some(task => ['uncertain', 'created-unverified', 'submitting', 'verifying'].includes(task.status)));
    resume.disabled ||= state.readOnly || !!historyValue() || state.plan?.phase !== 'paused' || !!state.plan?.stoppedAt || unresolved;
    const canVerifyHistory = !!historyValue() && (state.viewedBatches ?? []).some(batch => batch.tasks.some(task => !['success', 'exists'].includes(task.status) && !!task.intentAt));
    stop.disabled ||= state.readOnly || !locked(); verify.disabled ||= state.readOnly || (historyValue() ? state.plan?.phase === 'running' || !canVerifyHistory : state.plan?.phase !== 'paused' || !unresolved);
    enrich.disabled ||= state.readOnly || state.plan?.phase === 'running' || !(historyValue() ? state.viewedBatches : state.batches)?.some(batch => batch.tasks.some(task => !!task.actual?.unitId));
    retry.disabled ||= state.readOnly || state.plan?.phase !== 'paused' || !(state.batches ?? []).some(batch => batch.tasks.some(task => task.status === 'failed' && !task.intentAt && !task.actual?.unitId && task.attempts < 3));
    confirm.disabled = busy() || !confirmed || locked() || !!state.readOnly;
    history.disabled = busy() || !!confirmed;
    for (const input of tbody.querySelectorAll<HTMLInputElement>('input[data-observed-id]')) {
      input.disabled = busy() || !!state.readOnly || state.plan?.phase === 'running';
      const record = input.nextElementSibling as HTMLButtonElement;
      record.disabled = input.disabled || !new RegExp('^ca-app-' + input.dataset.observedId + '/\\d{10}$').test(input.value.trim());
    }
    restore.disabled ||= !historyValue() || historyValue().includes('|') || locked() || !!state.readOnly;
  }
  function resolveGroup(id: string): CreationGroup[] {
    const definition = state.presetGroups?.find(item => item.id === id);
    if (!definition) throw new Error('所选预设组不存在');
    return normalizeGroups(definition.presetIds.flatMap(presetId => {
      const preset = state.templates?.find(item => item.id === presetId);
      if (!preset) throw new Error('预设组中的预设已不存在，请先修复此组'); return preset.groups;
    }));
  }
  function renderMembers() {
    members.replaceChildren(...groupDraftIds.map((id, index) => {
      const preset = state.templates?.find(item => item.id === id), item = node('li', preset ? `${preset.name} · ${preset.groups.reduce((sum, group) => sum + group.rows.length, 0)} 条` : '预设不存在');
      const local = (text: string, run: () => void) => { const button = node('button', text); button.type = 'button'; button.disabled = blocked(); button.onclick = () => { if (blocked()) return; run(); renderMembers(); updateControls(); }; return button; };
      item.append(local('上移', () => { if (index) [groupDraftIds[index - 1], groupDraftIds[index]] = [groupDraftIds[index], groupDraftIds[index - 1]]; }),
        local('下移', () => { if (index < groupDraftIds.length - 1) [groupDraftIds[index + 1], groupDraftIds[index]] = [groupDraftIds[index], groupDraftIds[index + 1]]; }),
        local('移出组', () => { groupDraftIds.splice(index, 1); })); return item;
    }));
  }
  renderGroups(); renderApps(); updateControls();
  return { getConfig, destroy: () => host.remove(), update(patch) {
    state = { ...state, ...patch };
    if (patch.notice !== undefined) notice.textContent = patch.notice;
    if (patch.catalog) {
      if (publisher && publisher !== patch.catalog.publisherId) { selected = []; closePreview(); }
      publisher = patch.catalog.publisherId; selected = selected.filter(id => patch.catalog!.apps.some(app => app.appId === id));
      if (patch.selectCurrent && !selected.length && patch.catalog.apps.length === 1) selected = [patch.catalog.apps[0].appId]; renderApps();
    }
    if (patch.restoreConfig && configWasRestored !== JSON.stringify(patch.restoreConfig)) {
      groups = structuredClone(patch.restoreConfig.groups); activePresetGroupId = patch.restoreConfig.presetGroupId ?? ''; selected = patch.restoreConfig.apps.map(app => app.appId); configWasRestored = JSON.stringify(patch.restoreConfig); renderGroups(); renderApps();
    }
    if (patch.templates) { const value = presetSelect.value; presetSelect.replaceChildren(option('', '请选择预设'), ...patch.templates.map(item => option(item.id, item.name))); presetSelect.value = patch.templates.some(item => item.id === value) ? value : ''; const memberValue = groupPresetSelect.value; groupPresetSelect.replaceChildren(option('', '请选择已有预设'), ...patch.templates.map(item => option(item.id, item.name))); groupPresetSelect.value = memberValue; renderMembers(); }
    if (patch.presetGroups) { const value = groupSelect.value; groupSelect.replaceChildren(option('', '新建或选择预设组'), ...patch.presetGroups.map(item => option(item.id, item.name))); groupSelect.value = patch.presetGroups.some(item => item.id === value) ? value : ''; renderMembers(); }
    if (patch.history) { const values = new Set(historyValue().split('|')); history.replaceChildren(option('', '当前计划'), ...patch.history.map(item => option(item.id, item.label))); for (const item of history.options) item.selected = values.has(item.value); if (![...history.selectedOptions].some(item => item.value)) history.options[0].selected = true; }
    if (patch.batches || patch.plan || patch.viewedBatches) renderResults(); updateControls();
  } };
}
