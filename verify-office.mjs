import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createRequire} from 'node:module'
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'office-spec-'))
const port=26000+Math.floor(Math.random()*8000),base='http://127.0.0.1:'+port
const env={...process.env,HOST:'127.0.0.1',PORT:String(port),WB_OPEN:'0',PATROL_CODEX_MOCK:path.join(dir,'fake.cjs'),RELAY_TEST_EXEC:path.join(dir,'exec.cjs'),PATROL_FORCE:'0',PATROL_DRY:'0'}
for(const n of fs.readdirSync('.').filter(n=>/\.(mjs|js|html|md)$/.test(n)))fs.copyFileSync(n,path.join(dir,n))
fs.cpSync('office',path.join(dir,'office'),{recursive:true})
function write(n,s){fs.writeFileSync(path.join(dir,n),s)}
write('config.json','{}')
write('fake.cjs',`
const fs=require('fs'), jobs=JSON.parse(fs.readFileSync(0,'utf8').trim().split('\\n').pop());
const create=Array.from({length:12},(_,i)=>({title:['独立站识别与验证','资料采集','网站归属核对'][i]||'样本复测 '+i,step:'S'+i,executor:i?'worker':'cli',assignedName:i===2?'AI工作员-03':'',requirement:'验证数据',accept:'结果报告',dependsOn:i===3?['S11']:[]}))
console.log(JSON.stringify({actions:jobs.map(j=>({id:j.id,status:'doing',note:'主管完成规划',create}))}))
`)
write('exec.cjs',`
const {job,files}=JSON.parse(require('fs').readFileSync(0,'utf8'))
if(job.review&&!files.length)throw Error('未收到产物')
console.log(JSON.stringify(job.review?{status:'pass',note:'测试通过',tests:['模拟测试通过']}:{status:'submit',note:'已交付',files:[{name:'index.mjs',bytes:Buffer.from('ok').toString('base64')}]}))
`)
const start=(n)=>spawn(process.execPath,[n],{env,cwd:dir,stdio:['ignore','pipe','inherit']})
const run=async n=>{const r=start(n);r.stdout.resume();await new Promise(x=>r.once('exit',x));assert.equal(r.exitCode,0)}
async function api(route,b,st=200){
 const r=await fetch(base+route,b?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}:{});const j=await r.json();assert.equal(r.status,st,JSON.stringify(j).slice(0,120));return j
}
const server=start('server.mjs');let browser
try{
 await new Promise((ok,no)=>{server.stdout.once('data',ok);server.once('exit',no)})
 const staff=await api('/api/staff')
 assert.ok(staff.active.includes('AI工作员-04'))
 for(const [revision,action] of ['add','disable','restore'].entries()){
  const r=await api('/api/staff',{revision,action,name:'测试员'})
  assert.equal(r.active.includes('测试员'),action!=='disable')
 }
 console.log('PASS 动态名单')
 const boss={projectId:(await api('/misc/workflow',{action:'new',name:'老板直管测试',mode:'owner',requirement:'独立任务'})).projectId}
 const op=(action,b={})=>api('/misc/workflow',{...boss,action,...b})
 const see=async()=> (await api('/api/rooms?module=misc&projectId='+boss.projectId)).project
 await api('/misc/task',{...boss,title:'验证直管',requirement:'交付',assignedName:'AI工作员-03'})
 await op('resumeProject')
 await run('patrol.mjs');await run('engine.mjs')
 assert.equal((await see()).tasks.length,1)
 const taskId=(await see()).tasks[0].id
 await api('/misc/claim-next',{...boss,worker:'AI工作员-02',taskId},409)
 await api('/misc/claim-next',{...boss,worker:'AI工作员-03',taskId})
 await api('/misc/status',{...boss,taskId,worker:'AI工作员-03',status:'review'})
 await run('patrol.mjs');await run('engine.mjs')
 assert.equal((await see()).tasks[0].status,'review')
 await op('accept',{taskId,version:(await see()).planVersion})
 await op('close',{version:(await see()).planVersion})
 assert.ok((await see()).closed)
 console.log('PASS 老板直管派单、跳过主管、老板验收结项')
 const P={projectId:(await api('/misc/workflow',{action:'new',name:'中国企业官网发现',requirement:'拆单验证'})).projectId}
 const get=async()=> (await api('/api/rooms?module=misc&projectId='+P.projectId)).project
 const claim=(worker,taskId,st=200)=>api('/misc/claim-next',{...P,worker,taskId},st)
 await api('/code/workflow',{action:'new',name:'其他项目'})
 assert.equal((await get()).phase,'待主管接管')
 await run('patrol.mjs')
 const ts=(await get()).tasks
 assert.equal(ts.length,12)
 assert.equal(ts[3].waiting[0],ts[11].id)
 await claim('AI工作员-02',ts[2].id,409);await claim('AI工作员-02',ts[0].id,409)
 assert.equal((await claim('AI工作员-03')).task.id,ts[2].id)
 assert.equal((await claim('AI工作员-01')).task.id,ts[1].id)
 console.log('PASS 12 单整批创建，前向依赖、指名优先、主管隔离')
 await run('engine.mjs')
 assert.equal((await get()).tasks[0].status,'review')
 await run('engine.mjs')
 assert.equal((await get()).tasks[0].status,'done')
 const files=(await get()).tasks[0].files
 assert.equal(await (await fetch(base+'/misc/files/'+files[0].path)).text(),'ok')
 const raw=await fetch(base+'/misc/upload?taskId='+ts[1].id+'&projectId='+P.projectId+'&worker='+encodeURIComponent('AI工作员-01')+'&name=results.csv',{method:'POST',body:'company,domain'})
 assert.equal(raw.status,200,await raw.text())
 assert.equal((await api('/api/queue?worker=AI工作员-03')).jobs[0].taskId,ts[2].id)
 console.log('PASS 模拟主管自主执行与独立复验、实际文件下载、流式回传')

 const act=(action,taskId)=>api('/misc/workflow',{...P,action,taskId})
 const master=async paused=>api('/api/automation',{paused,epoch:(await api('/api/automation')).epoch})
 const jobs=async()=> (await api('/api/queue?worker=AI工作员-02')).jobs
 await act('pauseTask',ts[4].id)
 await claim('AI工作员-02',ts[4].id,409)
 assert.ok((await jobs()).length)
 await act('pauseProject')
 assert.equal((await jobs()).length,0)
 await master(true)
 await act('resumeProject')
 assert.equal((await jobs()).length,0)
 await claim('AI工作员-02',ts[5].id,409)
 const feedback=await fetch(base+'/misc/upload?taskId='+ts[1].id+'&projectId='+P.projectId+'&worker=AI工作员-01&name=offline.txt',{method:'POST',body:'returned'})
 assert.equal(feedback.status,200)
 await api('/misc/status',{...P,worker:'AI工作员-01',taskId:ts[1].id,status:'need_user',note:'等待授权'})
 assert.equal((await get()).tasks[1].status,'need_user')
 await api('/misc/status',{...P,worker:'AI工作员-01',taskId:ts[1].id,status:'review',note:'交付完成'})
 await run('patrol.mjs');await run('engine.mjs')
 assert.equal((await get()).tasks[1].status,'review')
 await act('pauseProject')
 await master(false)
 assert.equal((await jobs()).length,0)
 await act('resumeProject')
 assert.ok((await jobs()).length)
 await claim('AI工作员-02',ts[4].id,409)
 await act('resumeTask',ts[4].id)
 await claim('AI工作员-02',ts[4].id)
 await act('pauseTask',ts[4].id)
 assert.equal((await jobs()).some(x=>x.taskId===ts[4].id),false)
 await act('resumeTask',ts[4].id)
 assert.equal((await jobs())[0].taskId,ts[4].id)
 await api('/misc/status',{...P,worker:'AI工作员-02',taskId:ts[4].id,status:'blocked',note:'执行卡住'})
 await act('takeOver',ts[4].id)
 assert.equal((await get()).tasks[4].executor,'cli')
 console.log('PASS 总开关、项目优先、独立任务暂停、关闭时回传与授权、恢复保留暂停')
 if(process.env.EDGE_CHECK){
 const {chromium}=createRequire(import.meta.url)(process.env.EDGE_CHECK)
 browser=await chromium.launch({channel:'msedge',headless:true,args:['--disable-gpu']})
 const page=await browser.newPage({viewport:{width:1450,height:970}}),errors=[]
 page.on('pageerror',e=>errors.push(e.message));page.on('response',r=>{if(r.status()>=400&&!r.url().includes('favicon'))errors.push(r.status()+' '+r.url())})
 await page.goto(base+'/api/office/?module=misc&projectId='+P.projectId)
 await page.waitForSelector('#room button',{timeout:5000})
 await page.waitForTimeout(500)
 await page.screenshot({path:'../测试办公室.png'})
 page.on('dialog',dialog=>dialog.accept())
 await page.click('[data-go=master]')
 await page.getByText('开启自动工作',{exact:true}).waitFor({timeout:3500})
 await page.click('[data-go=master]')
 await page.getByText('暂停全部自动工作',{exact:true}).waitFor({timeout:3500})
 await page.click('[data-go=pauseProject]')
 await page.click('[data-go=resumeProject]')
 await page.waitForSelector('[data-go=pauseProject]')
 await page.click('[data-go=files]');await page.getByText('index.mjs',{exact:true}).last().waitFor({timeout:3000})
 await page.keyboard.press('Escape')
 await page.selectOption('#project',{label:'其他项目'})
 await page.waitForFunction(()=>!document.querySelector('.delivery'),null,{timeout:5000})
 await page.click('[data-go=theme]');await page.setViewportSize({width:390,height:840})
 await page.waitForTimeout(300);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
 await page.screenshot({path:'../测试办公室手机.png'})
 assert.deepEqual(errors,[])
 console.log('PASS Edge 电脑、手机宽度、成果弹窗、项目隔离、夜景')
 }
}finally{await browser?.close();server.kill();await new Promise(x=>setTimeout(x,200));if(path.dirname(dir)===os.tmpdir()&&path.basename(dir).startsWith('office-spec-'))fs.rmSync(dir,{recursive:true,force:true})}

