import type { Adapter, Batch, Identity, Task } from './types.ts';
import { copyDetailedResults, exportCsv, matchesRequestedConfiguration, transition } from './core.ts';
import { get, set, holdLock, uuid, sameIdentity, download, PREFIX } from './gm.ts';
import { performSerialJob as performJob } from './serial-job.ts';
import { reportBelongs, mayRetry, needsVerification } from './protocol.ts';
import type { Command, Job, Journal, Report } from './protocol.ts';
import { batchKey, createSerialPlan, flattenGroups, normalizeGroups, taskSettings, validateTargets } from './serial-model.ts';
import type { AppCatalog, CreationGroup, SerialAdapter, SerialConfig, SerialPlan } from './serial-model.ts';
import { deleteTemplate, listTemplates, saveTemplate } from './templates.ts';
import { mountWorkspace } from './workspace-panel.ts';
import { catalogMutation, deletePresetGroup, listPresetGroups, resolvePresetGroup, savePresetGroup } from './preset-groups.ts';
import type { WorkspacePanel } from './workspace-panel.ts';
import { filterResults, matchesResult } from './result-filter.ts';
import type { ResultFilter } from './result-filter.ts';

const planKey = (publisher: string, id: string) => 'plan:' + publisher + ':' + id;
const validId = (value: string) => /^[\w-]{20,80}$/.test(value);
const finished = (task: Task) => ['success', 'exists'].includes(task.status);
const unresolved = (task: Task) => !finished(task) && needsVerification(task);
export class SerialController {
  id = uuid(); panel!: WorkspacePanel; plan?: SerialPlan; batches: Batch[] = []; catalog?: AppCatalog;
  currentIdentity?: Identity; release?: () => void; lockedPublisher = ''; busy = false; pumping = false; readOnly = false;
  private disposed = false; private viewed: Batch[] = []; private interval?: ReturnType<typeof setInterval>;
  adapter: Adapter & Partial<SerialAdapter>;
  constructor(adapter: Adapter & Partial<SerialAdapter>) { this.adapter = adapter; }
  async init(): Promise<void> {
    this.panel = mountWorkspace({ identify: () => this.action(() => this.identify()), start: config => this.action(() => this.start(config)),
      pause: async () => this.pause('用户暂停'), resume: () => this.action(() => this.resume()), stop: async () => this.stop(),
      verify: historyId => this.action(() => this.verify(historyId)), retry: () => this.action(() => this.retry()),
      recordId: (batchId, taskId, id) => this.action(() => this.recordId(batchId, taskId, id)),
      enrichHistory: (id, filter) => this.action(() => this.enrichHistory(id, filter)),
      saveTemplate: async (name, groups, id) => { this.requireEditable(); const saved = await catalogMutation(() => saveTemplate(name, groups, id)); this.refreshTemplates(); return saved; },
      deleteTemplate: async id => { this.requireEditable(); await catalogMutation(() => deleteTemplate(id)); this.refreshTemplates(); },
      savePresetGroup: async (name, ids, id) => { this.requireEditable(); const saved = await catalogMutation(() => savePresetGroup(name, ids, id)); this.refreshTemplates(); return saved; },
      deletePresetGroup: async id => { this.requireEditable(); await catalogMutation(() => deletePresetGroup(id)); this.refreshTemplates(); },
      viewHistory: id => this.action(() => this.viewHistory(id)), restoreHistory: id => this.action(() => this.restoreHistory(id)),
      export: async (filter, id, viewFilter) => this.export(filter, id, viewFilter), copy: async id => this.copy(id), diagnostics: async () => this.diagnostics(),
    });
    this.refreshTemplates();
    try { await this.identify(); await this.load(); } catch (error) { this.notice((error as Error).message); }
    this.interval = setInterval(() => { if (this.plan?.phase === 'running') void this.pump(); }, 1200);
    window.addEventListener('beforeunload', this.unload);
  }
  private unload = () => { if (!this.readOnly && this.plan?.phase === 'running') this.pause('页面已离开，恢复后先核验再继续'); };
  destroy(): void { this.unload(); this.disposed = true; if (this.interval) clearInterval(this.interval); window.removeEventListener('beforeunload', this.unload); this.release?.(); this.release = undefined; this.panel.destroy(); }
  notice(message: string): void { this.panel.update({ notice: message }); }
  private refreshTemplates(): void { this.panel.update({ templates: listTemplates(), presetGroups: listPresetGroups() }); }
  private requireEditable(): void { if (this.plan && this.plan.phase !== 'done' || this.readOnly || this.pumping) throw new Error('请先结束或恢复当前任务'); }
  private publish(): void {
    if (this.viewed.length) this.viewed = this.viewed.map(batch => this.batches.find(current => batchKey(current) === batchKey(batch)) ?? batch);
    this.panel.update({ plan: this.plan, batches: this.batches, readOnly: this.readOnly, ...(this.viewed.length ? { viewedBatches: this.viewed } : {}) });
  }
  private async action(run: () => Promise<void>): Promise<void> {
    if (this.busy) throw new Error('上一操作仍在进行'); this.busy = true; this.panel.update({ busy: true });
    try { await run(); } finally { this.busy = false; this.panel.update({ busy: false }); }
  }
  private async acquire(publisher: string): Promise<void> {
    if (this.release && this.lockedPublisher === publisher) return;
    if (this.release) { this.release(); this.release = undefined; }
    this.release = await holdLock('admob-batch-controller:' + publisher); this.lockedPublisher = publisher; this.readOnly = false;
  }
  private releaseWhenIdle(): void {
    if (!this.pumping && (!this.plan || this.plan.phase === 'done')) { this.release?.(); this.release = undefined; }
  }
  private assertActiveAvailable(publisher: string, acceptedPlanId?: string, acceptedBatchId?: string): void {
    const active = get<{ appId?: string; id?: string; planId?: string } | undefined>('active:' + publisher, undefined);
    if (active?.planId) {
      const other = get<SerialPlan | undefined>(planKey(publisher, active.planId), undefined);
      if (other && other.phase !== 'done' && other.id !== acceptedPlanId) throw new Error('此发布商还有未完成计划，请先恢复或停止原计划');
    } else if (active?.appId && active.id) {
      const old = this.readBatch(publisher, active.appId, active.id);
      if (old.phase !== 'done' && old.id !== acceptedBatchId) throw new Error('此发布商还有旧批次待处理，请在任务历史中恢复原批次');
    }
  }
  private savePlan(): void { if (this.plan) { set(planKey(this.plan.publisherId, this.plan.id), this.plan); this.publish(); } }
  private saveBatch(batch: Batch): void {
    set(batchKey(batch), batch);
    const index = this.batches.findIndex(current => batchKey(current) === batchKey(batch)); if (index >= 0) this.batches[index] = batch;
    this.viewed = this.viewed.map(current => batchKey(current) === batchKey(batch) ? batch : current); this.publish();
  }
  private readBatch(publisher: string, appId: string, id: string): Batch {
    if (!validId(id)) throw new Error('批次 ID 无效');
    const batch = get<Batch | undefined>('batch:' + publisher + ':' + appId + ':' + id, undefined);
    if (!batch || batch.schema !== 1 || batch.id !== id || batch.identity.publisherId !== publisher || batch.identity.appId !== appId) throw new Error('未找到对应应用的批次记录');
    return batch;
  }
  async identify(): Promise<void> {
    if (this.plan?.phase === 'running' || this.pumping) throw new Error('当前计划正在执行，请先暂停再识别应用');
    if (/^\/v2\/apps\/list\/?$/.test(location.pathname)) {
      if (!this.adapter.scanApplications) throw new Error('当前页面暂不支持识别应用列表');
      this.notice('正在读取所有应用及分页…'); this.catalog = await this.adapter.scanApplications(); this.currentIdentity = undefined;
      this.panel.update({ catalog: this.catalog }); this.notice(`已识别 ${this.catalog.apps.length} 个应用，请选择目标应用。`);
    } else {
      const identity = await this.adapter.identify(); this.currentIdentity = identity;
      this.catalog = { publisherId: identity.publisherId, apps: [identity], total: 1, complete: true };
      this.panel.update({ catalog: this.catalog, selectCurrent: true }); this.notice('已识别当前应用；在所有应用页可以选择多个应用。');
    }
    this.refreshHistory();
  }
  private refreshHistory(): void {
    if (!this.catalog) return; const publisher = this.catalog.publisherId, history: { id: string; label: string; at: string }[] = [];
    for (const key of GM_listValues()) {
      if (key.startsWith(PREFIX + 'plan:' + publisher + ':')) {
        const plan = get<SerialPlan | undefined>(key.slice(PREFIX.length), undefined);
        if (plan?.schema === 2 && validId(plan.id)) history.push({ id: 'plan:' + plan.id, label: `${plan.presetGroupName ?? '单预设计划'} · ${plan.apps.length} 个应用 · ${plan.phase === 'done' ? '已结束' : '待处理'} · ${plan.createdAt} · ${plan.id}`, at: plan.createdAt });
      } else if (key.startsWith(PREFIX + 'batch:' + publisher + ':')) {
        const batch = get<Batch | undefined>(key.slice(PREFIX.length), undefined);
        if (batch?.schema === 1 && !batch.planId && validId(batch.id)) history.push({ id: 'batch:' + batch.identity.appId + ':' + batch.id,
          label: `${batch.identity.appName} · 旧批次 ${batch.tasks.filter(finished).length}/${batch.tasks.length} 成功 · ${batch.id}`, at: batch.createdAt });
      }
    }
    this.panel.update({ history: history.sort((a, b) => b.at.localeCompare(a.at)).map(({ id, label }) => ({ id, label })) });
  }
  async load(): Promise<void> {
    if (!this.catalog) return;
    const id = get<string | undefined>('latest-plan:' + this.catalog.publisherId, undefined);
    if (!id || !validId(id)) return;
    const saved = get<SerialPlan | undefined>(planKey(this.catalog.publisherId, id), undefined);
    if (!saved || saved.schema !== 2 || saved.id !== id || saved.publisherId !== this.catalog.publisherId) return;
    validateTargets(saved.apps); normalizeGroups(saved.groups);
    if (!Array.isArray(saved.batches) || saved.batches.length !== saved.apps.length
      || saved.batches.some((ref, index) => ref.appId !== saved.apps[index].appId)
      || new Set(saved.batches.map(ref => ref.id)).size !== saved.batches.length) throw new Error('计划的应用顺序或批次归属损坏，已阻止执行');
    const requests = flattenGroups(saved.groups);
    const batches = saved.batches.map((ref, index) => {
      const batch = this.readBatch(saved.publisherId, ref.appId, ref.id);
      if (batch.planId !== saved.id || batch.identity.appName !== saved.apps[index].appName || batch.tasks.length !== requests.length
        || batch.tasks.some((task, line) => JSON.stringify(taskSettings(batch, task)) !== JSON.stringify(requests[line]))) throw new Error('批次任务与已确认的计划不一致，已阻止执行');
      return batch;
    });
    this.batches = batches; this.plan = saved;
    if (saved.phase !== 'done') {
      try { await this.acquire(saved.publisherId); }
      catch { this.readOnly = true; this.publish(); this.notice('此发布商的任务正在其他页面处理；本页只读显示记录。'); return; }
      this.plan.controllerId = this.id; this.plan.phase = 'paused';
      for (const batch of this.batches) if (batch.phase !== 'done') { batch.controllerId = this.id; batch.phase = 'paused'; this.recoverBatch(batch); this.saveBatch(batch); }
      const next = this.batches.findIndex(batch => !batch.tasks.every(finished)); this.plan.cursor = next < 0 ? this.batches.length : next;
      this.savePlan();
      const apps = validateTargets(this.plan.apps);
      this.catalog = { publisherId: saved.publisherId, apps, total: apps.length, complete: true };
      this.panel.update({ catalog: this.catalog, restoreConfig: { apps, groups: saved.groups, ...(saved.presetGroupId ? { presetGroupId: saved.presetGroupId } : {}) } });
      this.notice('已恢复原计划并暂停。已有提交或 ID 的任务先核验，点击继续才执行未提交的任务。');
    }
    this.publish(); this.refreshHistory();
  }
  private recoverBatch(batch: Batch): void {
    for (const task of batch.tasks) {
      if (finished(task)) continue;
      const journal = task.assignmentId ? get<Journal | undefined>('journal:' + task.assignmentId, undefined) : undefined;
      const command = task.workerId ? get<Command | undefined>('command:' + task.workerId, undefined) : undefined;
      const owned = journal?.assignmentId === task.assignmentId && journal?.taskId === task.id && journal?.batchId === batch.id;
      if (owned && journal?.report && reportBelongs(journal.report, task, task.workerId ?? '')) {
        if (journal.report.actual?.unitId && !task.actual?.unitId) task.actual = { ...journal.report.actual, verified: false };
        if (journal.state === 'done' && ['result', 'error'].includes(journal.report.type)) this.applyTerminal(batch, task, journal.report);
      }
      if (finished(task)) continue;
      if (task.intentAt || owned && journal?.state === 'intent' || command?.grant) {
        if (!task.intentAt) task.intentAt = new Date().toISOString();
        this.markUncertain(task, task.actual?.unitId ? 'created-unverified' : 'uncertain', '检测到原提交记录，先按原 ID 核验，禁止重新创建');
      } else if (task.actual?.unitId) this.markUncertain(task, 'created-unverified', '已取得原 ID，保存配置待核验');
      else if (task.assignmentId && !['failed', 'stopped', 'conflict'].includes(task.status)) {
        if (owned && journal?.state === 'filling' && !command?.grant && task.workerId?.startsWith('single:')) transition(task, 'failed', '原单页已结束，匹配填表记录无提交意图、许可或结果，可手动重试');
        else this.markUncertain(task, 'uncertain', '原分配证据尚未完整，保留原记录等待核验');
      }
      if (task.workerId && command) set('command:' + task.workerId, { ...command, seq: command.seq + 1, grant: undefined, blocked: '原计划已恢复，旧分配禁止再次提交' });
    }
  }
  async start(config: SerialConfig): Promise<void> {
    this.requireEditable(); if (!this.catalog) throw new Error('请先识别应用');
    if (config.groups.length > 1 && !config.presetGroupId) throw new Error('多个预设必须先保存为预设组再执行');
    const built = createSerialPlan(config, this.id, location.href);
    if (built.plan.publisherId !== this.catalog.publisherId || config.apps.some(app => !this.catalog!.apps.some(known => known.appId === app.appId && known.appName === app.appName && known.publisherId === app.publisherId))) throw new Error('预览中的应用不在当前已识别列表，请重新识别');
    await this.acquire(built.plan.publisherId);
    try {
    if (config.presetGroupId) await catalogMutation(() => {
      const source = resolvePresetGroup(config.presetGroupId!);
      if (JSON.stringify(source.groups) !== JSON.stringify(normalizeGroups(config.groups))) throw new Error('预设组内容已更新，请重新载入并确认预览');
      built.plan.presetGroupName = source.definition.name;
      for (const batch of built.batches) { batch.presetGroupId = source.definition.id; batch.presetGroupName = source.definition.name; }
    });
    this.assertActiveAvailable(built.plan.publisherId);
    for (const batch of built.batches) set(batchKey(batch), batch);
    this.plan = built.plan; this.batches = built.batches;
    this.savePlan(); set('latest-plan:' + this.plan.publisherId, this.plan.id);
    this.plan.phase = 'running'; this.savePlan(); this.setActive(); this.refreshHistory(); this.notice('计划已开始：按应用顺序逐条创建并核验。');
    void this.pump();
    } finally { this.releaseWhenIdle(); }
  }
  private setActive(): void {
    if (!this.plan) return; const batch = this.batches[this.plan.cursor];
    if (batch) { set('active:' + this.plan.publisherId, { appId: batch.identity.appId, id: batch.id, planId: this.plan.id }); set('latest:' + batch.identity.publisherId + ':' + batch.identity.appId, batch.id); }
  }
  private async ensureApp(batch: Batch): Promise<void> {
    if (!this.currentIdentity || !sameIdentity(this.currentIdentity, batch.identity)) {
      if (!this.adapter.openApplication) throw new Error('当前环境不支持切换目标应用');
      this.currentIdentity = await this.adapter.openApplication(batch.identity, this.currentIdentity);
    }
    const actual = await this.adapter.identify();
    if (!sameIdentity(actual, batch.identity) || actual.appName !== batch.identity.appName) throw new Error('当前账号或应用与计划不一致，已暂停');
    this.currentIdentity = actual;
  }
  async pump(): Promise<void> {
    if (this.pumping || this.disposed || this.readOnly || !this.plan || this.plan.phase !== 'running') return;
    this.pumping = true;
    try {
      while (!this.disposed && this.plan?.phase === 'running') {
        const batch = this.batches[this.plan.cursor];
        if (!batch) {
          this.plan.phase = 'done'; this.plan.completedAt = new Date().toISOString(); this.plan.reason = '全部应用任务已完成'; this.savePlan();
          GM_deleteValue(PREFIX + 'active:' + this.plan.publisherId); this.release?.(); this.release = undefined; this.refreshHistory(); this.notice('所有应用的任务已完成，请核对并导出结果。'); break;
        }
        if (batch.tasks.every(finished)) {
          batch.phase = 'done'; batch.completedAt ??= new Date().toISOString(); this.saveBatch(batch); this.plan.cursor++; this.savePlan(); this.setActive(); continue;
        }
        if (batch.tasks.some(task => !finished(task) && task.status !== 'pending')) { this.pause('存在失败或待核验结果，处理后再继续'); break; }
        const task = batch.tasks.find(task => task.status === 'pending' && !task.assignmentId && !task.intentAt && !task.actual?.unitId);
        if (!task) { this.pause('存在原任务归属，禁止重复派发'); break; }
        await this.ensureApp(batch);
        if (this.plan.phase !== 'running') break;
        batch.controllerId = this.id; batch.phase = 'running'; this.saveBatch(batch);
        await this.execute(batch, task);
      }
    } catch (error) { this.pause((error as Error).message); }
    finally { this.pumping = false; if (this.plan?.phase === 'done') { this.release?.(); this.release = undefined; } this.publish(); }
  }
  private permission(batch: Batch, task: Task, job: Job, beforeClick?: boolean): void {
    const plan = this.plan && get<SerialPlan | undefined>(planKey(this.plan.publisherId, this.plan.id), undefined);
    const stored = get<Batch | undefined>(batchKey(batch), undefined), command = get<Command>('command:' + job.workerId, { seq: 0 });
    const assigned = stored?.tasks.find(row => row.id === task.id);
    if (!plan || plan.id !== this.plan?.id || plan.controllerId !== this.id || plan.phase !== 'running'
      || this.plan.phase !== 'running' || !stored || stored.controllerId !== this.id || stored.phase !== 'running'
      || assigned?.assignmentId !== job.assignmentId || assigned.workerId !== job.workerId
      || command.job?.assignmentId !== job.assignmentId || command.job.task.id !== task.id || command.blocked) throw new Error('计划已暂停、停止或归属变化，未点击创建');
    if ((beforeClick || task.intentAt) && (!command.grant || command.grant.assignmentId !== job.assignmentId || command.grant.expires <= Date.now())) throw new Error('提交许可缺失或过期，未点击创建');
  }
  private async execute(batch: Batch, task: Task): Promise<void> {
    const request = taskSettings(batch, task), workerId = 'single:' + this.id;
    task.assignmentId = uuid(); task.workerId = workerId; task.attempts++;
    const job: Job = { batch: { id: batch.id, identity: structuredClone(batch.identity), format: request.format, mode: request.mode,
      partnerBidding: request.partnerBidding, controllerId: this.id, phase: 'running' }, task: structuredClone(task), assignmentId: task.assignmentId, workerId, kind: 'create' };
    this.saveBatch(batch); set('command:' + workerId, { seq: 1, job } satisfies Command);
    await performJob(job, this.adapter, async data => {
      const report: Report = { ...data, id: uuid(), at: Date.now(), workerId };
      if (!reportBelongs(report, task, workerId)) throw new Error('本地回执与任务分配不匹配');
      if (report.type === 'intent') {
        this.permission(batch, task, job);
        if (task.intentAt || task.actual?.unitId) throw new Error('本任务已有提交记录，禁止重复许可');
        const identity = await this.adapter.identify(); this.permission(batch, task, job);
        if (!sameIdentity(identity, batch.identity) || identity.appName !== batch.identity.appName) throw new Error('提交前应用身份不一致');
        task.intentAt = new Date().toISOString(); transition(task, 'submitting', '提交意图已持久化'); this.saveBatch(batch);
        const command = get<Command>('command:' + workerId, { seq: 0 });
        set('command:' + workerId, { ...command, seq: command.seq + 1, ack: report.id, grant: { assignmentId: job.assignmentId, expires: Date.now() + 10000 } });
      } else if (report.type === 'stage') {
        this.mergeActual(task, report.actual);
        const prior = get<Journal | undefined>('journal:' + job.assignmentId, undefined);
        if (prior && prior.state !== 'done' && (!prior.report?.actual?.unitId || report.actual?.unitId)) set('journal:' + job.assignmentId, { ...prior, report });
        if (report.stage === 'filling') transition(task, 'filling', report.reason);
        else if (report.stage === 'verifying' || report.stage === 'created') transition(task, 'verifying', report.stage === 'created' ? '已记录本次真实 ID' : report.reason);
        this.saveBatch(batch);
      } else if (report.type === 'result' || report.type === 'error') {
        set('journal:' + job.assignmentId, { assignmentId: job.assignmentId, taskId: task.id, batchId: batch.id, state: 'done', report } satisfies Journal);
        this.applyTerminal(batch, task, report); this.saveBatch(batch);
        const command = get<Command>('command:' + workerId, { seq: 0 }); set('command:' + workerId, { ...command, seq: command.seq + 1, ack: report.id, grant: undefined });
        if (!finished(task) && this.plan?.phase === 'running') this.pause(task.reason || '存在待处理结果');
      }
    }, beforeClick => this.permission(batch, task, job, beforeClick));
  }
  private mergeActual(task: Task, actual: Task['actual']): void {
    if (!actual) return;
    if (task.actual?.unitId && actual.unitId && task.actual.unitId !== actual.unitId) throw new Error('回执返回了不同 ID，保留原 ID 等待核验');
    task.actual = { ...task.actual, ...actual, ...(task.actual?.unitId ? { unitId: task.actual.unitId } : {}) };
  }
  private verificationState(task: Task, reason: string): void {
    if (task.status === 'pending' || task.status === 'filling') transition(task, 'uncertain', reason);
    if (task.status !== 'verifying') transition(task, 'verifying', reason);
  }
  private markUncertain(task: Task, status: 'uncertain' | 'created-unverified', reason: string): void {
    if (finished(task)) return;
    if (status === 'created-unverified' && !['submitting', 'verifying', 'uncertain', 'created-unverified'].includes(task.status)) this.verificationState(task, reason);
    transition(task, status, reason);
  }
  private applyTerminal(batch: Batch, task: Task, report: Report): void {
    if (finished(task)) return; this.mergeActual(task, report.actual); const request = taskSettings(batch, task), actual = task.actual;
    task.format = request.format; task.mode = request.mode; task.partnerBidding = request.partnerBidding;
    const verified = report.status === 'success' && !!actual?.verified && actual.name === task.name && actual.format === request.format
      && new RegExp('^ca-app-' + batch.identity.publisherId + '/\\d{10}$').test(actual.unitId ?? '')
      && sameIdentity(actual as Identity, batch.identity) && matchesRequestedConfiguration(actual, task.floor, request.mode, request.partnerBidding);
    if (verified) { this.verificationState(task, '读取保存配置'); transition(task, 'success', report.reason || '保存后配置核验一致'); }
    else if (actual?.unitId) this.markUncertain(task, 'created-unverified', report.reason || '已取得 ID，配置待核验');
    else if (task.intentAt || report.status === 'uncertain') this.markUncertain(task, 'uncertain', report.reason || '提交结果待核验');
    else if (task.status !== 'stopped') transition(task, 'failed', report.reason || '尚未提交，任务失败');
  }
  pause(reason: string): void {
    if (!this.plan || this.readOnly || this.plan.phase === 'done') return;
    this.plan.phase = 'paused'; this.plan.reason = reason;
    for (const batch of this.batches) if (batch.phase === 'running') { batch.phase = 'paused'; this.saveBatch(batch); }
    this.savePlan(); this.notice(reason);
  }
  async resume(): Promise<void> {
    if (!this.plan || this.plan.phase !== 'paused' || this.plan.stoppedAt) throw new Error('当前计划不能继续');
    if (this.pumping) throw new Error('正在收集原任务结果，请稍后继续');
    if (this.batches.some(batch => batch.tasks.some(task => unresolved(task) || task.status === 'failed' || task.status === 'conflict'))) throw new Error('请先核验已有提交，或重试明确失败项');
    await this.acquire(this.plan.publisherId); this.plan.controllerId = this.id;
    for (const batch of this.batches) if (batch.phase !== 'done') { batch.controllerId = this.id; this.saveBatch(batch); }
    this.plan.phase = 'running'; this.plan.reason = ''; this.savePlan(); this.setActive(); this.notice('计划已继续，只执行尚未提交的任务。'); void this.pump();
  }
  stop(): void {
    if (!this.plan || this.readOnly || this.plan.phase === 'done') return;
    const now = new Date().toISOString(); this.plan.phase = 'done'; this.plan.stoppedAt = now; this.plan.completedAt = now; this.plan.reason = '用户停止'; this.savePlan();
    for (const batch of this.batches) {
      batch.stopRequestedAt = now; batch.phase = 'done'; batch.completedAt ??= now;
      for (const task of batch.tasks) {
        if (task.status === 'pending' && !task.assignmentId && !task.intentAt && !task.actual?.unitId) transition(task, 'stopped', '用户停止，尚未执行');
        if (task.workerId && task.assignmentId) {
          const command = get<Command | undefined>('command:' + task.workerId, undefined);
          if (command?.job?.assignmentId === task.assignmentId) set('command:' + task.workerId, { ...command, seq: command.seq + 1, grant: undefined, blocked: '计划已停止' });
        }
      }
      this.saveBatch(batch);
    }
    GM_deleteValue(PREFIX + 'active:' + this.plan.publisherId); this.refreshHistory(); this.notice('已停止。已有 ID 和提交记录保留，未决结果可在历史中核验。');
    if (!this.pumping) { this.release?.(); this.release = undefined; }
  }
  async retry(): Promise<void> {
    if (!this.plan || this.plan.phase !== 'paused' || this.pumping || this.readOnly) throw new Error('请先暂停并收齐结果');
    let count = 0;
    for (const batch of this.batches) {
      for (const task of batch.tasks) if (mayRetry(task)) { task.assignmentId = undefined; task.workerId = undefined; transition(task, 'pending', '明确未提交，等待用户继续'); count++; }
      this.saveBatch(batch);
    }
    this.notice(`已准备 ${count} 条明确未提交的重试任务，请点击继续。`);
  }
  private historyBatches(id: string): Batch[] {
    if (!this.catalog) throw new Error('请先识别当前发布商');
    if (id.includes('|')) {
      const ids = [...new Set(id.split('|'))]; if (ids.length > 100) throw new Error('一次最多选择 100 个历史条目');
      return [...new Map(ids.flatMap(id => this.historyBatches(id)).map(batch => [batchKey(batch), batch])).values()];
    }
    if (id.startsWith('plan:')) {
      const plan = get<SerialPlan | undefined>(planKey(this.catalog.publisherId, id.slice(5)), undefined);
      if (!plan || plan.schema !== 2 || plan.publisherId !== this.catalog.publisherId || !validId(plan.id)) throw new Error('历史计划无效');
      return plan.batches.map(ref => this.readBatch(plan.publisherId, ref.appId, ref.id));
    }
    const match = id.match(/^batch:(ca-app-pub-\d{16}~\d{10}):([\w-]{20,80})$/);
    if (!match) throw new Error('请选择有效历史任务'); return [this.readBatch(this.catalog.publisherId, match[1], match[2])];
  }
  async viewHistory(id: string): Promise<void> { this.viewed = id ? this.historyBatches(id) : []; this.panel.update({ viewedBatches: this.viewed }); }
  async restoreHistory(id: string): Promise<void> {
    if (id.includes('|')) throw new Error('请选择一个计划或批次进行恢复');
    this.requireEditable(); const batches = this.historyBatches(id);
    if (batches.every(batch => batch.phase === 'done')) throw new Error('所选历史任务已结束，可查看、核验或导出');
    await this.acquire(batches[0].identity.publisherId);
    try {
    this.assertActiveAvailable(batches[0].identity.publisherId, id.startsWith('plan:') ? id.slice(5) : undefined, id.startsWith('batch:') ? batches[0].id : undefined);
    if (id.startsWith('plan:')) {
      const plan = get<SerialPlan>(planKey(batches[0].identity.publisherId, id.slice(5)), undefined as never);
      set('latest-plan:' + plan.publisherId, plan.id); await this.load(); return;
    }
    const batch = batches[0], groups: CreationGroup[] = batch.tasks.map(task => {
      const request = taskSettings(batch, task); return { ...request, prefix: '', prefixEnabled: false, rows: [{ name: task.name, floor: task.floor }] };
    });
    const created = createSerialPlan({ apps: [batch.identity], groups }, this.id, location.href);
    this.plan = { ...created.plan, startedAt: batch.startedAt ?? batch.confirmedAt ?? created.plan.startedAt,
      ...(batch.stopRequestedAt ? { stoppedAt: batch.stopRequestedAt } : {}), batches: [{ appId: batch.identity.appId, id: batch.id }] };
    this.batches = [batch]; batch.controllerId = this.id; batch.planId = this.plan.id; batch.execution = 'single'; batch.concurrency = 1; batch.phase = 'paused';
    this.recoverBatch(batch); this.saveBatch(batch); this.savePlan(); set('latest-plan:' + this.plan.publisherId, this.plan.id); this.setActive();
    this.panel.update({ restoreConfig: { apps: [batch.identity], groups } }); this.refreshHistory(); this.notice('已恢复原批次，先核验已有提交后再继续；原 ID 和分配保留。');
    } finally { this.releaseWhenIdle(); }
  }
  async verify(historyId = ''): Promise<void> {
    if (this.pumping || this.plan?.phase === 'running' || this.readOnly) throw new Error('请先暂停并收齐原执行结果');
    const batches = historyId ? this.historyBatches(historyId) : this.batches;
    if (!batches.length) throw new Error('没有可核验的任务'); await this.acquire(batches[0].identity.publisherId);
    try {
    if (historyId) this.viewed = batches;
    for (const batch of batches) {
      for (const task of batch.tasks.filter(unresolved)) {
        const id = task.actual?.unitId; if (!id) continue;
        const request = taskSettings(batch, task); this.verificationState(task, '只读核验已知广告位 ID'); this.saveBatch(batch);
        try {
          await this.ensureApp(batch);
          if (!this.adapter.verifyById) throw new Error('当前页面无法按 ID 核验');
          const actual = await this.adapter.verifyById(batch.identity, id, task.name, request.format, task.floor, request.mode, request.partnerBidding);
          if (actual.unitId !== id) throw new Error('核验返回不同 ID，保留原 ID');
          this.applyTerminal(batch, task, { id: uuid(), workerId: task.workerId ?? '', at: Date.now(), type: 'result', status: actual.verified ? 'success' : 'created-unverified', actual, reason: '已按原 ID 核验保存配置' });
        } catch (error) { this.markUncertain(task, 'created-unverified', '只读核验失败：' + (error as Error).message); }
        this.saveBatch(batch);
      }
    }
    this.publish(); this.notice('只读核验完成。未取得 ID 的任务继续保留；核验通过后由你点击继续。');
    } finally { this.releaseWhenIdle(); }
  }
  async enrichHistory(historyId = '', filter: ResultFilter = {}): Promise<void> {
    if (this.pumping || this.plan?.phase === 'running' || this.readOnly) throw new Error('请先暂停创建任务，再补充历史信息');
    const batches = historyId ? this.historyBatches(historyId) : this.batches;
    if (!batches.length) throw new Error('没有可补充的历史任务');
    await this.acquire(batches[0].identity.publisherId); let checked = 0, failed = 0;
    const total = batches.reduce((sum, batch) => sum + batch.tasks.filter(task => task.actual?.unitId && matchesResult(batch, task, filter)).length, 0);
    try {
      if (historyId) this.viewed = batches;
      for (const batch of batches) {
        if (!batch.identity.appName) {
          const known = this.catalog?.apps.find(app => sameIdentity(app, batch.identity));
          if (known) batch.identity.appName = known.appName;
        }
        for (const task of batch.tasks.filter(task => matchesResult(batch, task, filter))) {
          const id = task.actual?.unitId; if (!id) continue;
          const request = taskSettings(batch, task); this.notice(`正在只读补充历史信息 ${checked + 1}/${total}：${batch.identity.appName} / ${task.name}`);
          try {
            if (!batch.identity.appName) throw new Error('应用名称缺失，请先在所有应用页重新识别');
            await this.ensureApp(batch); if (!this.adapter.verifyById) throw new Error('当前页面不支持按 ID 核验');
            const actual = await this.adapter.verifyById(batch.identity, id, task.name, request.format, task.floor, request.mode, request.partnerBidding);
            if (!actual.verified || actual.unitId !== id || actual.name !== task.name || actual.format !== request.format || !sameIdentity(actual, batch.identity)
              || !matchesRequestedConfiguration(actual, task.floor, request.mode, request.partnerBidding)) throw new Error('保存后的配置与原请求不一致，保留历史原值');
            if (finished(task)) { task.actual = actual; task.format = request.format; task.mode = request.mode; task.partnerBidding = request.partnerBidding; }
            else { this.verificationState(task, '只读补充原 ID 信息'); this.applyTerminal(batch, task, { id: uuid(), workerId: task.workerId ?? '', at: Date.now(), type: 'result', status: 'success', actual, reason: '已按原 ID 补充并核验保存信息' }); }
            delete task.historyCheckError;
          } catch (error) { failed++; task.historyCheckError = (error as Error).message; }
          task.historyCheckedAt = new Date().toISOString(); checked++; this.saveBatch(batch);
        }
      }
      this.notice(`历史信息补充结束：已核对 ${checked} 条，${failed} 条未能补充；原 ID 和创建记录保留。`);
    } finally { this.releaseWhenIdle(); }
  }
  async recordId(batchId: string, taskId: string, id: string): Promise<void> {
    if (this.pumping || this.plan?.phase === 'running' || this.readOnly) throw new Error('请先暂停再录入 ID');
    const batch = [...this.batches, ...this.viewed].find(batch => batch.id === batchId), task = batch?.tasks.find(task => task.id === taskId);
    if (!batch || !task || !task.intentAt || !unresolved(task) || !new RegExp('^ca-app-' + batch.identity.publisherId + '/\\d{10}$').test(id)) throw new Error('任务或广告位 ID 无效');
    if (task.actual?.unitId && task.actual.unitId !== id) throw new Error('已有不同的原 ID，禁止覆盖');
    await this.acquire(batch.identity.publisherId); task.actual = { ...task.actual, unitId: id, publisherId: batch.identity.publisherId, appId: batch.identity.appId, verified: false };
    this.markUncertain(task, 'created-unverified', '已记录成功说明中的 ID，等待核验'); this.saveBatch(batch);
    const history = this.viewed.includes(batch) && !this.batches.includes(batch) ? 'batch:' + batch.identity.appId + ':' + batch.id : '';
    await this.verify(history);
  }
  export(filter: 'all' | 'success' | 'exceptions', historyId = '', viewFilter: ResultFilter = {}): void {
    const batches = filterResults(historyId ? this.historyBatches(historyId) : this.batches, viewFilter);
    if (!batches.length) throw new Error('没有可导出的结果');
    const csv = batches.map((batch, index) => { const part = exportCsv(batch, filter); return index ? part.slice(part.indexOf('\r\n') + 2) : part; }).join('');
    download('AdMob-' + (historyId ? 'history' : this.plan?.id ?? batches[0].id) + '-' + filter + '.csv', csv, 'text/csv;charset=utf-8');
  }
  copy(historyId = ''): void { const batches = historyId ? this.historyBatches(historyId) : this.batches; GM_setClipboard(copyDetailedResults(batches), 'text'); const count = batches.reduce((sum, batch) => sum + batch.tasks.length, 0); this.notice(`已一次性复制 ${batches.length} 个应用批次、${count} 条任务的全部五列信息。未取得 ID 的单元格留空。`); }
  diagnostics(): void { download('AdMob-diagnostics-' + Date.now() + '.json', JSON.stringify({ schema: 2, at: new Date().toISOString(), phase: this.plan?.phase, counts: this.batches.map(batch => batch.tasks.reduce<Record<string, number>>((counts, task) => { counts[task.status] = (counts[task.status] ?? 0) + 1; return counts; }, {})), page: this.adapter.diagnostics() }, null, 2), 'application/json;charset=utf-8'); }
}
