import {spawn,spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import * as wf from './workflow.mjs';
import {zipText} from './preview.mjs';
import {fileURLToPath} from 'node:url';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'relay-spec-'));
const port=23000+Math.floor(Math.random()*10000), base='http://127.0.0.1:'+port+'/';
const env={...process.env,HOST:'127.0.0.1',PORT:String(port),WB_OPEN:'0',PATROL_CODEX_MOCK:path.join(root,'mock.cjs'),PATROL_DRY:'0',PATROL_FORCE:'0'};
fs.cpSync('office',path.join(root,'office'),{recursive:true});
for(const f of fs.readdirSync('.').filter(x=>/\.(mjs|js|html|md)$/.test(x)))fs.copyFileSync(f,path.join(root,f));
function write(n,x){fs.writeFileSync(path.join(root,n),typeof x==='string'?x:JSON.stringify(x))}
write('config.json',{});fs.mkdirSync(path.join(root,'data'));
write('data/misc-state.json',{tasks:[{id:'old',title:'【暂存】测试项目档案',status:'blocked',requirement:'资料',files:[]}],workers:[],supervisor:{status:'idle'}});
write('data/state.json',{projects:[{id:'p1',name:'已完成',shots:[{id:'d1',status:'done'}]},{id:'p2',name:'待开',shots:[]}]});
write('data/code-state.json',{projects:[{id:'c1',name:'代码',tasks:[],workers:[]}]});
write('mock.cjs',String.raw`const fs=require('fs');const batch=JSON.parse(fs.readFileSync(0,'utf8').trim().split('\n').pop());
fs.appendFileSync('calls',JSON.stringify(batch.map(x=>x.id))+'\n');
console.log(JSON.stringify({actions:batch.filter(j=>!j.project.startsWith('故障')).map(j=>j.type==='plan'?{id:j.id,note:'阶段测试',create:['A','B','C'].map(step=>({title:step,step,requirement:'实现',accept:'通过',dependsOn:step==='C'?['A','B']:[]}))}:{id:j.id,note:'已核对',verdict:j.delivery.accept==='返工'?'rework':'pass'})}));`);
const server=spawn(process.execPath,['server.mjs'],{cwd:root,env,stdio:['ignore','pipe','inherit']});
async function req(route,b,status=200){
 const r=await fetch(base+route,b?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}:{});
 const s=await r.text();assert.equal(r.status,status,route+' '+s.slice(0,300));return JSON.parse(s)}
const get=()=>req('misc/state.json');
const patrol=()=>new Promise((res,rej)=>{const p=spawn(process.execPath,['patrol.mjs'],{cwd:root,env,stdio:['ignore','pipe','inherit']});let out='';p.stdout.on('data',x=>out+=x);p.on('close',c=>c?rej(Error(out)):res(out))});
const calls=()=>fs.readFileSync(path.join(root,'calls'),'utf8').trim().split('\n').map(JSON.parse);
try{
 await new Promise((resolve,reject)=>{server.stdout.once('data',resolve);server.once('exit',()=>reject(Error('启动失败')))});
 for(const m of ['','misc/','drama/','code/','api/']){
  const html=await (await fetch(base+m)).text();assert.match(html,/<html/i);
  for(const x of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi))if(!x[0].includes('speculationrules'))new Function(x[1]);
 }
 let d=await get();assert.equal(d.projects[0].references[0].id,'old');assert.equal(d.tasks.length,0);
 const projectId='misc-main',P={projectId};
 const second=(await req('misc/workflow',{action:'new',name:'项目二'})).projectId;
 await req('misc/supervisor',{requirement:'缺项目'},409);
 await req('misc/supervisor',{...P,requirement:'拆单测试'});
 await patrol();{let p=(await get()).projects[0];if(p.planVersion!==p.supervisor.lastPlan)console.log((await req('api/monitor')).runs[0],p.tasks.length)}await patrol();assert.equal(calls().length,1);
 d=await get();assert.equal(d.projects[1].tasks.length,0);assert.equal(d.tasks.length,3);
 const [a,b,c]=d.tasks;
 assert.equal(c.ready,false);console.log('PASS 旧资料迁移、项目隔离、主管拆单、重复巡检');
 const claim=worker=>req('misc/claim-next',{...P,worker});
 await req('misc/claim-next',{...P,worker:'AI工作员-01',taskId:c.id},409);
 const got=await Promise.all(['AI工作员-01','AI工作员-02'].map(claim));assert.notEqual(got[0].task.id,got[1].task.id);
 await req('misc/claim-next',{...P,worker:'AI工作员-01'},409);
 await req('code/task',{projectId:'c1',title:'测试'});
 await req('code/claim-next',{projectId:'c1',worker:'AI工作员-01'},409);
 await req('drama/shot',{projectId:'p1',title:'重复'},409);
 await req('misc/workflow',{...P,taskId:c.id,action:'deps',dependsOn:[c.id]},409);
 for(const {task:t,worker} of got){
  await req('misc/upload',{...P,taskId:t.id,worker,name:'test.md',content:'OK'});
  await req('misc/status',{...P,taskId:t.id,worker,status:'review'});
  await req('misc/claim-release',{taskId:t.id,worker},409);
 }
 await patrol();d=await get();assert.equal(d.tasks[2].ready,true);assert.equal(d.tasks[0].verdict,'pass');
 await patrol();await patrol();assert.equal(calls().length,2);assert.equal((await get()).tasks.length,3);
 console.log('PASS 并发领取、跨模块单人单任务、依赖解锁、重复创建拦截、待验收禁止释放');
 await req('misc/workflow',{...P,action:'reopen',taskId:a.id,note:'调整'});
 await req('misc/task',{...P,id:a.id,accept:'返工'});await claim('AI工作员-01');await req('misc/upload',{...P,taskId:a.id,worker:'AI工作员-01',name:'fix.txt',content:'v3'});await req('misc/status',{...P,taskId:a.id,worker:'AI工作员-01',status:'review'});await patrol();assert.deepEqual(calls().at(-1),['misc/misc-main/'+a.id]);
 d=await get();assert.equal(d.tasks[0].status,'todo');assert.equal(d.tasks[2].ready,false);
 await req('misc/claim-next',{...P,worker:'AI工作员-03',taskId:a.id},409);const r=await claim('AI工作员-01');assert.equal(r.task.id,a.id);
 await req('misc/status',{...P,taskId:a.id,status:'blocked',worker:'AI工作员-01',note:'暂停'});
 await req('misc/claim-release',{...P,taskId:a.id,worker:'AI工作员-01'});
 await req('misc/workflow',{...P,action:'assignName',taskId:a.id,assignedName:'AI工作员-03'});await claim('AI工作员-03');await req('misc/upload',{...P,taskId:a.id,worker:'AI工作员-03',name:'fix.txt',content:'v2'});await req('misc/status',{...P,taskId:a.id,status:'review',worker:'AI工作员-03'});
 await patrol();assert.equal((await get()).tasks[0].status,'blocked');
 await req('misc/workflow',{...P,action:'reopen',taskId:a.id,note:'调整'});
 await req('misc/task',{...P,id:a.id,accept:'通过'});await req('misc/workflow',{...P,action:'assignName',taskId:a.id,assignedName:'AI工作员-01'});await claim('AI工作员-01');await req('misc/upload',{...P,taskId:a.id,worker:'AI工作员-01',name:'final.txt',content:'ok'});
 await req('misc/status',{...P,taskId:a.id,status:'review',worker:'AI工作员-01'});await patrol();
 assert.equal((await claim('AI工作员-02')).task.id,c.id);
 await req('misc/status',{...P,taskId:c.id,status:'need_user',worker:'AI工作员-02',note:'授权'});
 assert.equal((await req('approvals')).items[0].projectId,projectId);
 await req('misc/status',{...P,taskId:c.id,status:'doing',worker:'AI工作员-02'});
 await req('misc/upload',{...P,taskId:c.id,worker:'AI工作员-02',name:'report.txt',content:'OK'});
 await req('misc/status',{...P,taskId:c.id,status:'review',worker:'AI工作员-02'});await patrol();
 await req('misc/workflow',{...P,action:'close',version:(await get()).projects[0].planVersion});
 const n=calls().length;await patrol();await patrol();assert.equal(calls().length,n);
 assert.equal((await claim('AI工作员-01')).task,null);await req('misc/task',{...P,title:'重复派单'},409);
 console.log('PASS 单版本复核、原单返工、重复失败暂停、交接、手机提醒、完结后零调用');
 await req('misc/workflow',{projectId:second,action:'rename',name:'故障测试'});
 await req('misc/supervisor',{projectId:second,requirement:'重试'});await patrol();await patrol();await patrol();await patrol();
 assert.equal(calls().length,n+3);assert.equal((await req('approvals')).items[0].projectId,second);
 console.log('PASS 失败三次后通知并停止，项目完结未被重启');
}finally{server.kill();await new Promise(r=>setTimeout(r,150));if(path.dirname(root)===os.tmpdir()&&path.basename(root).startsWith('relay-spec-'))fs.rmSync(root,{recursive:true,force:true})}

