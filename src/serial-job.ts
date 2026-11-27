import type { Adapter, Batch, Task } from './types.ts';
import { classifyLookup } from './core.ts';
import { get, set, sameIdentity, uuid, serializeSubmission } from './gm.ts';
import type { Command, Job, Journal, Report } from './protocol.ts';


function ownsJournal(job:Job,journal:Journal):boolean {
  return journal.assignmentId===job.assignmentId && journal.taskId===job.task.id && journal.batchId===job.batch.id;
}
function knownId(job:Job,actual:Report['actual']):boolean {
  return !!actual?.unitId && /^ca-app-pub-\d{16}\/\d{10}$/.test(actual.unitId)
    && actual.unitId.startsWith(`ca-app-${job.batch.identity.publisherId}/`);
}
function ownsReport(job:Job,report:Report):boolean {
  return report.assignmentId===job.assignmentId && report.taskId===job.task.id && report.workerId===job.workerId;
}
function persistStage(job:Job,report:Report):void {
  const key='journal:'+job.assignmentId;
  const previous=get<Journal|undefined>(key,undefined);
  if(!previous || !ownsJournal(job,previous) || !ownsReport(job,report))throw new Error('执行进度缺少匹配的持久化分配，已阻止覆盖');
  if(previous.state==='done')return;
  const priorId=previous.report?.actual?.unitId;
  if(priorId && report.actual?.unitId && priorId!==report.actual.unitId)throw new Error('本分配已取得不同广告位 ID，保留原 ID 等待核验');
  // Empty telemetry must never erase an exact receipt while the controller
  // is frozen. A terminal report replaces this proof only after it is saved.
  if(priorId && !report.actual?.unitId)return;
  set(key,{...previous,report} satisfies Journal);
}

export async function performSerialJob(job:Job, adapter:Adapter, emit:(r:Omit<Report,'id'|'at'|'workerId'>)=>Promise<void>, permission:(beforeClick?:boolean)=>void):Promise<void> {
  const {batch,task,assignmentId,workerId}=job;
  const journalKey='journal:'+assignmentId;
  const old=get<Journal|undefined>(journalKey,undefined);
  const report=(r:Omit<Report,'id'|'at'|'workerId'>)=>emit({...r,assignmentId,taskId:task.id});
  if(old){
    if(!ownsJournal(job,old))throw new Error('持久化分配属于其他任务或批次，禁止执行或覆盖');
    if(old.state==='done' && old.report){
      if(!ownsReport(job,old.report))throw new Error('终态回执与原任务分配不匹配，禁止覆盖');
      await report(old.report);return;
    }
    if(old.state==='intent') {
      const actual=old.report && ownsReport(job,old.report) && knownId(job,old.report.actual)
        ? {...old.report.actual,verified:false} : undefined;
      await report({type:'result',status:actual?'created-unverified':'uncertain',actual,reason:'执行页在提交意图后恢复，禁止再次点击创建；请核验真实结果'});return;
    }
    // A previous page instance cannot have clicked create without an intent journal.
    if(job.kind==='create') {await report({type:'error',status:'failed',reason:'执行页在填表期间恢复；已确认本分配没有提交意图，等待手动重试'});return;}
  }
  const checkIdentity=async()=>{
    const identity=await adapter.identify();
    if(!sameIdentity(identity,batch.identity))throw Object.assign(new Error('发布商或应用与批次不一致'),{fatal:true});
  };
  const checkpoint=async()=>{permission();await checkIdentity();};
  let intent=!!task.intentAt || job.kind==='verify';
  let latestActual=task.actual;
  try{

    await checkIdentity();
    if(job.kind==='verify'){
      if(!task.actual?.unitId){
        await report({type:'result',status:'uncertain',reason:'缺少本次创建的广告位 ID，请保留原执行页或录入成功说明中的 ID 后核验'});
        return;
      }
      if(task.actual?.unitId && adapter.verifyById){
        try{
          const actual=await adapter.verifyById(batch.identity,task.actual.unitId,task.name,batch.format,task.floor,batch.mode ?? task.mode ?? 'manual',batch.partnerBidding);
          await report({type:'result',status:actual.verified?'success':'created-unverified',actual,reason:actual.verified?'按已知广告位 ID 核验保存配置一致':'已取得 ID，保存后配置未完整核验'});
        }catch(error){
          const e=error as Error & {actual?:Report['actual']};
          await report({type:'error',status:'created-unverified',actual:e.actual||task.actual,reason:e.message});
        }
        return;
      }
      if(batch.partnerBidding === true){
        await report({type:'result',status:'created-unverified',actual:task.actual,reason:'无法按 ID 核验合作平台出价设置，保留已知 ID'});
        return;
      }
      await adapter.home(batch.identity);
      const found=await adapter.lookup(batch.identity,task.name);
      const classification=classifyLookup(found,batch.identity,batch.format,task.name,task.floor,batch.mode ?? task.mode ?? 'manual');
      // A missing item, or a name alone, never proves a prior submit failed or succeeded.
      const actual=classification.actual;
      const exactKnownId=!!task.actual?.unitId && actual?.unitId===task.actual.unitId;
      if(task.actual?.unitId && !exactKnownId){await report({type:'result',status:'created-unverified',actual:task.actual,reason:'同名查询结果与已取得广告位ID不一致，保留原ID等待核验'});return;}
      await report({type:'result',status:classification.status==='exists' && exactKnownId?'success':'created-unverified',actual:exactKnownId?actual:task.actual,reason:classification.status==='pending'?'暂未找到记录，不能证明创建失败；继续保留待核验':classification.reason});
      return;
    }
    await checkpoint();
    // AdMob allows duplicate ad-unit names. A same-name existing unit is not a
    // reason to reject the user's request; the new unit ID is captured after
    // submit and used as the unique verification key.
    set(journalKey,{assignmentId,taskId:task.id,batchId:batch.id,state:'filling'} satisfies Journal);
    await report({type:'stage',stage:'filling'});
    await adapter.prepare(batch.identity,batch.format,task.name,task.floor,checkpoint,batch.mode ?? task.mode ?? 'manual',batch.partnerBidding);
    await report({type:'stage',stage:'filling',reason:'表单已读回，等待提交许可'});
    await checkpoint();
    await serializeSubmission(batch.identity.publisherId,async recordClick=>{
      // Waiting workers have no grant or submit intent. Recheck cancellation
      // and ownership once the preceding worker has released the submit lock.
      await checkpoint();
      // The controller durably stores submitting + intent before acknowledging this message.
      intent=true;
      await report({type:'intent'});
      await checkpoint();
      set(journalKey,{assignmentId,taskId:task.id,batchId:batch.id,state:'intent'} satisfies Journal);
      await adapter.submit(()=>{permission(true);recordClick();});
    });
    if(adapter.waitForUnitId){
      const createdId=await adapter.waitForUnitId().catch(()=>undefined);
      if(createdId){
        if(!knownId(job,{unitId:createdId}))throw new Error('创建说明返回的广告位 ID 与本发布商不符，保留提交意图等待核验');
        const mode=batch.partnerBidding?'partner-bidding':batch.mode ?? task.mode ?? 'manual';
        latestActual={unitId:createdId,publisherId:batch.identity.publisherId,appId:batch.identity.appId,name:task.name,format:batch.format,mode,partnerBidding:batch.partnerBidding===true,floor:mode==='manual'?task.floor:'',currency:mode==='manual'?'USD':'',verified:false};
        // Capture and read back the exact receipt before any verifying report
        // or ACK can block. This proof survives a controller suspension.
        persistStage(job,{id:uuid(),at:Date.now(),workerId,assignmentId,taskId:task.id,type:'stage',stage:'created',actual:latestActual});
        await report({type:'stage',stage:'created',actual:latestActual});
      }
    }
    await report({type:'stage',stage:'verifying',actual:latestActual});
    const actual=await adapter.verify(batch.identity,batch.format,task.name,task.floor,batch.mode ?? task.mode ?? 'manual',batch.partnerBidding);
    if(latestActual?.unitId && actual.unitId!==latestActual.unitId)throw Object.assign(new Error('保存后核验返回不同广告位 ID，保留原 ID 等待核验'),{actual:{...latestActual,verified:false}});
    latestActual=actual;
    await report({type:'result',status:actual.verified?'success':'created-unverified',actual,reason:actual.verified?'保存后配置核验一致':'已取得广告位 ID，配置尚未全部核验'});
  }catch(error){
    const e=error as Error & {actual?:Report['actual'];fatal?:boolean};
    // Transport failures after a terminal result must not replace a durably saved ID/result.
    const completed=get<Journal|undefined>(journalKey,undefined);
    if(completed?.state==='done' && completed.report)return;
    let actual=latestActual?.unitId
      ? e.actual?.unitId && latestActual.unitId!==e.actual.unitId
        ? {...latestActual,verified:false}
        : {...latestActual,...e.actual,unitId:latestActual.unitId,verified:false}
      : e.actual || latestActual;
    // A delayed ACK can fail after the platform has already shown its receipt.
    // Preserve that exact task's ID before reporting the transport error.
    if(intent && !actual?.unitId && adapter.recoverCreatedId){
      try{
        const recovered=adapter.recoverCreatedId(batch.identity,task.name,batch.format);
        if(recovered && /^ca-app-pub-\d{16}\/\d{10}$/.test(recovered) && recovered.startsWith(`ca-app-${batch.identity.publisherId}/`)){
          actual={unitId:recovered,publisherId:batch.identity.publisherId,appId:batch.identity.appId,name:task.name,format:batch.format,verified:false};
        }
      }catch{/* Conflicting or absent receipts cannot certify this task. */}
    }
    const status:Task['status']=actual?.unitId?'created-unverified':intent?'uncertain':'failed';
    await report({type:'error',status,reason:e.message,actual,fatal:e.fatal});
  }
}
