import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as wf from './workflow.mjs';
import {pipeline} from 'node:stream/promises';
import {Transform} from 'node:stream';

export async function spool(req,res,root){
 const tmp=path.join(root,'.incoming-'+crypto.randomUUID());
 let length=0;
 const clear=()=>{try{fs.unlinkSync(tmp)}catch{}};
 res.once('close',clear);
 try{
  await pipeline(req,new Transform({transform(chunk,enc,cb){
   length+=chunk.length;
   cb(length>200*1024**2?Error('超过 200 MiB'):null,chunk);
  }}),fs.createWriteStream(tmp,{flags:'wx',mode:0o600}));
  if(!length||res.destroyed)wf.fail('空文件或连接关闭');
  return {length,save:file=>fs.renameSync(tmp,file)};
 }catch(e){clear();throw e}
}
export function setup({getBoard,commit,DATA,ROOT,send,sendJson,readBody,internal,beat,verifyWorker,control}){
 const names=['misc','code','drama'], cache=new Map();
 function list(mod){
  if(!names.includes(mod))wf.fail('工作类型无效');
  const f=path.join(DATA,mod==='drama'?'state.json':mod+'-state.json');
  const stat=fs.statSync(f),tag=[stat.ino,stat.mtimeMs,stat.size].join('.');
  if(cache.get(mod)?.tag!==tag){
   const projects=getBoard(mod).projects;
   const summary=projects.filter(p=>!(['c-demo','p-example'].includes(p.id)&&/^示例项目/.test(p.name))).map(p=>({module:mod,mode:p.mode||'cli',id:p.id,name:p.name,phase:wf.phase(p),total:wf.items(p).length,done:wf.items(p).filter(t=>wf.passed(p,t)).length,available:wf.running(p)?wf.items(p).filter(t=>wf.available(p,t)&&!wf.target(p,t)).length:0}));
   cache.set(mod,{tag,summary,projects,active:projects.filter(wf.active)});
  }
  return cache.get(mod);
 }
 const overview=()=>names.flatMap(m=>list(m).summary);
 const all=()=>names.flatMap(m=>list(m).active.map(p=>({m,p})));
 function endpoint(req,res,rest,u){
  const route=rest[0],param=k=>u.searchParams.get(k);
  if(route==='office'){
   if(!rest[1]&&!u.pathname.endsWith('/')){res.writeHead(302,{Location:'/api/office/'+u.search});return res.end()}
   const file=rest.slice(1).join('/')||'index.html';
   if(!/^(index\.html|(?:office|styles)\.css|(?:app|office|anchors)\.mjs|assets\/(?:desk(?:0[1-9]|10)|office-(?:day|night)-v2)\.png)$/.test(file))return send(res,404,'not found');
   const type={'.mjs':'text/javascript','.css':'text/css','.html':'text/html','.png':'image/png'}[path.extname(file)];
   return send(res,200,fs.readFileSync(path.join(ROOT,'office',file)),type+(file.endsWith('.png')?'':'; charset=utf-8'),{'Cache-Control':file.endsWith('.png')?'private,max-age=86400':'no-cache'});
  }
  if(route==='rooms'){
   const m=param('module'),id=param('projectId'),projects=overview();
   const p=m&&id?list(m).projects.find(x=>x.id===id):null;
   const project=p?{...wf.view(p),module:m}:null;
   if(project&&['已完结','待老板验收'].includes(project.phase)){
    project.summary=['# '+project.name,'',project.phase,'',project.supervisor.plan||'',...wf.items(project).flatMap(t=>['','## '+t.title,'负责人 '+(t.claimedBy||t.assignedName||'未记录'),t.audit?.note||t.log?.at(-1)?.note||'',...t.files.map(f=>'- '+f.name)])].join('\n');
   }
   if(project)for(const t of wf.items(project)){if(t.lease)t.lease={until:t.lease.until};if(control().paused)t.ready=t.claimable=false}
   return sendJson(res,200,{projects,project,roster:wf.roster,control:control()});
  }
  if(route==='queue'){
   if(control().paused)return sendJson(res,200,{jobs:[],paused:true,message:'已暂停，仅接收已有任务回传'});
   const name=String(param('worker')||'').trim();
   if(!name||wf.key(name)==='codex')wf.fail('请填写自己的工作员名字');
   beat(name);
   let jobs=[];
   for(const {m,p} of all()){
    if(!wf.running(p))continue;
    for(const t of wf.items(p)){
     if(t.paused)continue;const target=wf.target(p,t),own=wf.key(t.claimedBy)===wf.key(name);
     if(own&&t.status==='doing'||wf.roster.includes(wf.canonical(name))&&wf.available(p,t)&&(!target||wf.key(name)===wf.key(target)))
       jobs.push({module:m,projectId:p.id,project:p.name,taskId:t.id,title:t.title,priority:own?0:target?1:2,assignedName:target,status:t.status,feedback:t.feedback});
    }
   }
   return sendJson(res,200,{jobs:jobs.sort((a,b)=>a.priority-b.priority)});
  }
  if(route==='dispatch'){
   if(!internal(req))wf.fail('仅内部调度');
   const output={};if(control().paused)return sendJson(res,200,output);
   for(const m of names){
    const projects=list(m).active.filter(p=>{
     if(p.mode==='owner')return false;const s=p.supervisor;
     if(s.claimedBy&&s.claimedBy!=='CODEX')return false;
     return (!s.plannedIntent?(!s.lastPlan||s.lastPlan!==wf.planVersion(p)):s.plannedIntent!==wf.intent(p))||
      wf.items(p).some(t=>!t.paused&&t.status==='review'&&!wf.verdict(p,t)&&!needsTest(p,t));
    });
    output[m]={projects:projects.map(p=>({...p,gate:control().epoch+'/'+(p.gateEpoch||0)})),roster:wf.roster};
   }
   return sendJson(res,200,output);
  }
 }
 const needsTest=(p,t)=>!!(t.status==='review'&&t.files?.length&&(t.executor==='cli'||t.testRequired||p.tasks&&!t.projectId||t.files.some(f=>/\.(js|mjs|py|cjs|ts|go|rs|java|sh|jsx|tsx)$/i.test(f.name))));
 const now=()=>new Date().toISOString();
 const log=(t,note)=>{t.updatedAt=now();t.log.push({at:t.updatedAt,note,by:'CODEX',status:t.status})};
 const stamp=(p,t)=>wf.version(p,t)+':'+p.supervisor.epoch+':'+JSON.stringify((t.dependsOn||[]).map(id=>wf.version(p,wf.items(p).find(x=>x.id===id))));
 function job(body){
   const candidates=[];
   let busy=false;
   for(const {m,p} of all()){
    if(p.mode==='owner'||!wf.running(p)||m==='drama')continue;
    for(const t of wf.items(p)){
     if(t.paused||wf.waiting(p,t).length)continue; if(t.lease&&Date.parse(t.lease.until)>Date.now()){busy=true;continue}
     if(t.execError&&Date.parse(t.execError.retry)>Date.now())continue;
     if(t.lease||wf.available(p,t)&&t.executor==='cli'||needsTest(p,t)&&!wf.verdict(p,t))candidates.push({m,p,t});
    }
   }
   if(busy||!candidates.length)return {};
   const c=candidates.sort((a,b)=>(a.t.execError?.count||0)-(b.t.execError?.count||0)||String(a.t.updatedAt).localeCompare(String(b.t.updatedAt)))[0];
   const d=getBoard(c.m),p=d.projects.find(x=>x.id===c.p.id),ts=wf.items(p),t=ts.find(x=>x.id===c.t.id);
   const review=t.status==='review',token=crypto.randomUUID();
   if(!review){t.status='doing';t.claimedBy='CODEX';t.claimedAt=now()}
   t.lease={token,stamp:stamp(p,t),until:new Date(Date.now()+35*60000).toISOString()};
   log(t,review?'主管正在验证交付':'主管正在编写及测试');
   commit(c.m,d);
   const refs=[t,...ts.filter(x=>t.dependsOn?.includes(x.id))];
   return {token,module:c.m,projectId:p.id,taskId:t.id,review,project:p.name,goal:p.supervisor.requirement,rules:p.rules,
     task:{title:t.title,description:t.desc||t.requirement,accept:t.accept,feedback:t.feedback,latest:t.log.slice(-4,-1)},
     inputs:[...refs.map(x=>({id:x.id,title:x.title,files:x.files})),{id:'assets',files:p.assets||[]}]};
 }
 function finish(b){
   if(!names.includes(b.module))wf.fail('类型错误');
   const d=getBoard(b.module),p=d.projects.find(x=>x.id===b.projectId);
   if(!p||p.mode==='owner')wf.fail('未找到项目');
   const t=wf.items(p).find(x=>x.id===b.taskId);
   if(!t?.lease||!b.token||t.lease.token!==b.token)wf.fail('本轮已失效');
   if((control().paused||p.paused||t.paused)&&t.status==='review'){delete t.lease;log(t,'暂停期间不自动验收，恢复后重审');commit(b.module,d);return {stale:true}}
   if(!wf.running({...p,paused:false})||t.lease.stamp!==stamp(p,t)||wf.waiting(p,t).length){
    delete t.lease;if(t.status==='doing'){t.status='todo';t.claimedBy='';t.claimedAt=''}
    log(t,'项目或交付有变化，旧执行结果未覆盖');commit(b.module,d);return {stale:true}
   }
   delete t.lease;
   const note=String(b.note||'').trim();
   if(!note)wf.fail('缺少执行说明');
   if(b.status==='error'){
    const count=(t.execError?.count||0)+1;
    t.execError={count,at:now(),retry:new Date(Date.now()+(count>=3?60:10)*60000).toISOString(),message:note};
    if(t.status==='doing'){t.status='todo';t.claimedBy='';t.claimedAt=''}
    log(t,'执行异常，等待重试 · '+note.split('\n')[0]);
   }else{
    delete t.execError;
    const review=t.status==='review';
    if(!['pass','rework','insufficient','submit','need_user','blocked'].includes(b.status))wf.fail('执行状态无效');
    if(!review&&b.status==='submit'&&!b.files?.length)wf.fail('无成果不能提交');
    if(review&&['pass','rework','insufficient'].includes(b.status)){
      if(b.status==='pass'&&!b.tests?.length)wf.fail('缺少验证记录');
      wf.applyResult(p,b.module,{taskId:t.id,version:wf.version(p,t),note,verdict:b.status});
    }else if(['blocked','need_user'].includes(b.status)){
      t.status=b.status;if(t.status==='need_user')t.needApproval={at:now(),note,by:'CODEX'};
    }else if(!review&&b.status==='submit')t.status='review';
    else wf.fail('执行与验收角色冲突');
    const report={name:'主管'+(review?'验收':'执行')+'记录.md',bytes:Buffer.from(note+'\n\n'+(b.tests||[]).join('\n')).toString('base64')};
    for(const f of [...(review?[]:b.files||[]),report]){
      const rel='uploads/office/'+crypto.createHash('sha256').update(b.module+':'+p.id).digest('hex')+'/'+crypto.randomUUID();
      fs.mkdirSync(path.join(DATA,path.dirname(rel)),{recursive:true});
      const bytes=Buffer.from(f.bytes,'base64');
      fs.writeFileSync(path.join(DATA,rel),bytes,{mode:0o600,flag:'wx'});
      t.files.push({name:String(f.name).slice(0,240),path:rel,by:'CODEX',kind:f===report?'report':'output',size:bytes.length,at:now()});
    }
    if(t.audit&&review)t.audit.version=wf.version(p,t);
    log(t,note);
   }
   if(b.usage)t.lastUsage=b.usage;
   if(t.audit&&t.status==='done')t.audit.version=wf.version(p,t);
   commit(b.module,d);return {ok:true}
 }
 return {list,overview,endpoint,job,finish,needsTest};
}

