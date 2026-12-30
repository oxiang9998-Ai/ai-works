import crypto from 'node:crypto';
export const items=p=>p.tasks||p.shots||[];
export const fail=message=>{throw Object.assign(new Error(message),{statusCode:409})};
const hash=v=>crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const key=s=>String(s??'').normalize('NFKC').toLowerCase().replace(/\s+/g,'');
export const roster=['AI工作员-01','AI工作员-02','AI工作员-03','AI工作员-04'];
export const canonical=name=>roster.find(n=>key(n)===key(name))||String(name||'').trim();
export function staffed(name){
 if(!roster.includes(canonical(name)))fail('请使用固定工作员姓名 '+roster.join('、'));
 return canonical(name);
}
export const closed=p=>p.supervisor?.status==='done'||(p.mode!=='owner'&&!p.supervisor?.reopened && !p.supervisor?.requirement?.trim() && items(p).length>0 && items(p).every(t=>t.status==='done'));
// 项目先行。未启动、暂停、交付待验及已完结项目均不能接单。
export const enabled=p=>!p?.paused&&(p.mode==='owner'||!!p?.supervisor?.requirement?.trim())&&!['blocked','need_user','done'].includes(p.supervisor.status)&&!['p-example','c-demo'].includes(p.id);
export const complete=p=>!!items(p).length&&items(p).every(t=>passed(p,t)&&!t.needApproval);
export const active=p=>enabled(p)&&!complete(p);
export const running=p=>active(p)&&(p.mode==='owner'||p.supervisor.status==='doing');
export function checkOpen(p){if(!p||closed(p))fail('项目已完结，请先明确重开项目')}
export function checkRunning(p){if(!running(p))fail('项目未开工、已暂停或等待老板验收')}
export const version=(p,t)=>hash([p.id,p.rules,p.supervisor?.requirement,t.id,t.title,t.desc,t.requirement,t.accept,t.scope,t.scene,t.dialogue,t.prompt,t.duration,t.note||'',t.dependsOn,t.revision,(t.files||[]).map(f=>[f.path,f.size,f.at,f.name,f.note])]);
export const verdict=(p,t)=>['review','done'].includes(t.status)&&t.audit?.version===version(p,t)?t.audit.verdict:'';
export const passed=(p,t)=>!!t&&(t.status==='done'||verdict(p,t)==='pass');
export const waiting=(p,t)=>(t.dependsOn||[]).filter(id=>!passed(p,items(p).find(x=>x.id===id)));
export const target=(p,t)=>t.executor==='cli'?'CODEX':t.assignedName||p.workers?.find(w=>w.id===t.assignee)?.name||t.assignee||'';
export function assign(t,name='',executor='worker'){
 name=canonical(name).slice(0,40);
 if(!['worker','cli'].includes(executor)||['doubao','deepseek','豆包'].includes(key(name)))fail('执行方式或姓名错误');
 t.executor=executor==='cli'||key(name)==='codex'?'cli':'worker';
 t.assignedName=t.executor==='cli'?'CODEX':name;t.assignee='';
}
export const available=(p,t)=>!t.paused&&t.status==='todo'&&!t.claimedBy&&!waiting(p,t).length&&!/【暂存|暂不执行|暂存.不执行/.test(t.title);
export const ready=(p,t,w='')=>running(p)&&available(p,t)&&(!target(p,t)||key(w)===key(target(p,t)));
export function pick(pool,worker){
 const a=pool.filter(running).flatMap(p=>items(p).filter(t=>available(p,t)).map(t=>({p,t})));
 return a.find(({p,t})=>key(target(p,t))===key(worker))||a.find(({p,t})=>!target(p,t));
}
export const phase=p=>closed(p)?'已完结':p.paused?'已暂停':({blocked:'已暂停',need_user:'等待老板决策'}[p.supervisor?.status]||(!enabled(p)?'未启动':complete(p)?'待老板验收':p.mode==='owner'?'进行中':p.supervisor.status==='doing'?'进行中':'待主管接管'));
export function requireOwner(p,t,name){
 if(!name)return;
 const who=p.workers?.find(w=>w.id===name)?.name||name;
 if(!t.claimedBy||key(who)!==key(t.claimedBy)||target(p,t)&&key(target(p,t))!==key(who))fail('请使用本单实际领取人');
}
export function reopen(p,t,note){
 const prev=canonical(t.claimedBy||target(p,t)), prior=roster.includes(prev)||key(prev)==='codex'?prev:'';
 if(!String(note||'').trim())fail('请填写修改要求');
 const affected=new Set([t.id]);
 for(let again=true;again;){
  again=false;
  for(const z of items(p))if(!affected.has(z.id)&&z.dependsOn?.some(id=>affected.has(id))){
   if(z.status==='doing')fail('请先交接正在执行的下游任务');
   affected.add(z.id);again=true;
  }
 }
 for(const z of items(p).filter(x=>affected.has(x.id))){
  if(z!==t&&z.status==='todo')continue;
  assign(z,z===t?prior:z.claimedBy||target(p,z));
  z.status='todo';z.claimedBy='';z.claimedAt='';z.revision=(z.revision||0)+1;
  delete z.needApproval;delete z.audit;delete z.lease;delete z.execError;
  z.reworks=0;z.feedback=z===t?note:'前置任务已重开，请根据新交付重新验证';
  z.log.push({at:new Date().toISOString(),note:z.feedback,by:'老板',status:'todo'});
 }
}
export function deps(p,t,ids){
 if(ids===undefined)return;
 if(!Array.isArray(ids)||ids.some(i=>!items(p).some(x=>x.id===i)))fail('前置任务必须在本项目中');
 const seen=new Set();
 function visit(id){if(id===t.id)fail('不能循环依赖');if(seen.has(id))return;seen.add(id);for(const d of items(p).find(x=>x.id===id)?.dependsOn||[])visit(d)}
 ids.forEach(visit);t.dependsOn=[...new Set(ids)];
}
export function transition(p,t,status,body,worker){
 checkOpen(p);if(p.mode==='owner'&&status==='done'&&t.status!=='done')fail('请由老板验收');if(status&&status!==t.status){if((p.paused||t.paused)&&t.claimedBy&&['doing','blocked','need_user'].includes(t.status)&&['blocked','need_user','review','frames'].includes(status)){}else {if(t.paused)fail('任务暂停中');checkRunning(p)}}
 if(t.status==='done'&&status!=='done'&&!body.reopen)fail('已完成任务须明确重开');
 if(!status||status===t.status)return;
 if(status==='review'&&t.priorFiles!=null&&t.files.length<=t.priorFiles)fail('返工后需上传新成果');
 if(status==='todo'&&t.status!=='todo'){
   if(worker||!body.reopen)fail('请使用明确重开或交接操作');
   t.claimedBy='';t.claimedAt='';t.assignee='';t.revision=(t.revision||0)+1;
 }
 if(status==='doing'&&t.status!=='approved'&&(!t.claimedBy||!['need_user','blocked'].includes(t.status)))fail('请先通过公共池领取');
 if(status==='doing'&&(!active(p)||waiting(p,t).length))fail('项目暂停或前置任务未通过');
 if(worker&&status==='approved')fail('需由老板确认画面');
 if(worker&&t.lease)fail('主管执行中');
 if(worker&&status==='done'&&(!p.shots||!['approved','doing'].includes(t.status)||!t.files?.length||!(t.status==='approved'||t.log?.some(x=>x.status==='approved'))))fail('工作员交付请提交 review');
 if(worker&&!t.claimedBy&&!t.assignee)fail('请先领取任务');
 if(status==='review'&&!['doing','need_user','blocked'].includes(t.status)&&worker)fail('仅在做任务可以交付');
}
export const planVersion=p=>hash([p.id,p.name,p.rules,p.supervisor?.requirement,p.supervisor?.epoch,items(p).map(t=>[t.id,t.status,version(p,t),verdict(p,t),t.claimedBy])]);
// 领取、释放、进度变化不需要重新规划。只在启动、需求变更或明确重排时调用。
export const intent=p=>hash([p.id,p.rules,p.supervisor.requirement,p.supervisor.epoch]);
export function view(p){
 return {...p,phase:phase(p),closed:closed(p),planVersion:planVersion(p),[p.shots?'shots':'tasks']:items(p).map(t=>({...t,assignedName:target(p,t),ready:ready(p,t),claimable:running(p)&&available(p,t),waiting:waiting(p,t),verdict:verdict(p,t)}))};
}
export function applyResult(p,mod,b){
 const now=new Date().toISOString(), s=p.supervisor;
 if(p.mode==='owner'||!active(p)||!s.requirement.trim()||(s.claimedBy&&s.claimedBy!=='CODEX'))fail('主管已暂停或变更');
 const note=String(b.note||'').trim().slice(0,3000);
 if(!note)fail('缺少结论');
 if(b.taskId){
   const t=items(p).find(x=>x.id===b.taskId);
   if(!t||t.paused||t.status!=='review'||version(p,t)!==b.version||verdict(p,t))fail('交付已变更或已有结论');
   if(!['pass','insufficient','rework','need_user'].includes(b.verdict))fail('无效审核结论');
   if(!t.files?.length&&b.verdict==='pass')fail('无附件不能自动通过');
   t.audit={at:now,version:b.version,verdict:b.verdict,note};
   delete t.needApproval;
   if(b.verdict==='pass'){t.status='done';delete t.feedback}
   if(['rework','insufficient'].includes(b.verdict)){
     const original=canonical(t.claimedBy||target(p,t));assign(t,roster.includes(original)||key(original)==='codex'?original:''); t.feedback=note;t.priorFiles=t.files?.length||0;
     t.status=t.reworks?'blocked':'todo';t.reworks=(t.reworks||0)+1;
     t.revision=(t.revision||0)+1;t.claimedBy='';t.claimedAt='';t.assignee='';
   }
   if(b.verdict==='need_user'){t.status='need_user';t.needApproval={at:now,note,by:'CODEX'}}
   t.log.push({at:now,by:'CODEX',status:t.status,note:'主管审核 · '+({pass:'通过并完成',insufficient:'证据不足',rework:'返工',need_user:'需人工介入'}[b.verdict])+'：'+note});
   t.updatedAt=now;
   s.updatedAt=now;s.log.push({at:now,by:'CODEX',status:s.status,note:t.title+' · '+note});
   return;
 }
 if(planVersion(p)!==b.version)fail('项目已变化，本次计划作废');
 const batch=b.create===undefined?[]:b.create;
 if(!Array.isArray(batch)||!['doing','need_user','blocked'].includes(b.status||'doing'))fail('方案格式错误');
 if(batch.length&&b.status&&b.status!=='doing')fail('暂停时不能派单');
 const available=new Map(items(p).map(t=>[t.step||t.id,t.id]));
 const staged=[];
 for(const x of batch){
   if(!x||typeof x!=='object'||(x.dependsOn!==undefined&&!Array.isArray(x.dependsOn)))fail('子单格式错误，请检查依赖列表');
   const step=String(x.step||'').trim().slice(0,80), title=String(x.title||'').trim().slice(0,100);
   const req=String(x.requirement||'').trim().slice(0,16000);
   if(!step||!title||!req||!x.accept)fail('缺少步骤、标题、要求或验收标准');
   const old=items(p).find(t=>key(t.step||t.id)===key(step)||key(t.title)===key(title));
   if(old){if(key(old.title)!==key(title)||old.step&&key(old.step)!==key(step))fail('步骤或标题冲突 '+step);available.set(step,old.id);continue}
   const id=({misc:'mt-',drama:'s-',code:'t-'})[mod]+crypto.randomBytes(6).toString('hex');
   const t={id,title,step,accept:String(x.accept).slice(0,8000),createdBy:'CODEX',status:'todo',files:[],claimedBy:'',claimedAt:'',createdAt:now,updatedAt:now,log:[{at:now,status:'todo',by:'CODEX',note:'主管拆单 · '+step}]};
   if(mod==='misc')Object.assign(t,{projectId:p.id,requirement:req,workers:[]});
   else if(mod==='code')Object.assign(t,{desc:req,scope:'',assignee:''});
   else Object.assign(t,{scene:req,dialogue:String(x.dialogue||''),prompt:String(x.prompt||''),duration:String(x.duration||'')});
   if(x.assignedName&&key(x.assignedName)!=='codex')staffed(x.assignedName);
   assign(t,x.assignedName,x.executor??(mod==='code'&&!x.assignedName?'cli':'worker'));
   if(mod==='drama'&&t.executor==='cli')fail('短剧镜头需保留人工确认，交由工作员执行');
   items(p).push(t);staged.push([t,x]);available.set(step,id);
 }
 // 先解析整份计划，再由服务端一次原子落盘。支持跨批、前向引用。
 for(const [t,x] of staged)deps(p,t,(x.dependsOn||[]).map(v=>available.get(v)||v));
 if(!items(p).length&&(!b.status||b.status==='doing'))fail('没有可执行步骤，请补充计划');
 s.claimedBy='CODEX';s.claimedAt||=now;s.status=b.status||'doing';s.updatedAt=now;
 if(s.status==='need_user')s.needApproval={at:now,note,by:'CODEX'};
 s.plan=note;s.log.push({at:now,by:'CODEX',status:s.status,note});s.lastPlan=planVersion(p);s.plannedIntent=intent(p);
}

