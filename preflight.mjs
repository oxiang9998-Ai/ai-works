// 只读检查，不调用模型，不输出配置或任务内容
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {engineKey} from './diagnostics.mjs'
const root=path.dirname(fileURLToPath(import.meta.url))
const check=(ok,label)=>{if(!ok)throw Error(label);console.log('OK',label)}
try{
 check(Number(process.versions.node.split('.')[0])>=20,'Node 20+')
 for(const file of ['server.mjs','workflow.mjs','hub.mjs','engine.mjs','patrol.mjs','diagnostics.mjs','preview.mjs','office/app.mjs','office/index.html','office/office.mjs','office/office.css','office/styles.css','office/anchors.mjs']){
   fs.accessSync(path.join(root,file),fs.constants.R_OK)
 }
 check(fs.readdirSync(path.join(root,'office/assets')).filter(n=>n.endsWith('.png')).length>=12,'办公室资源')
 const file=path.join(root,'config.json')
 fs.accessSync(file,fs.constants.R_OK)
 const c=JSON.parse(fs.readFileSync(file,'utf8'))
 check(!!(c.user&&c.pass&&c.sessionSecret),'当前运行用户能读取登录配置及内部授权')
 if(process.platform==='linux')check(!(fs.statSync(file).mode&7),'配置未向其他用户开放')
 fs.accessSync(path.join(root,'data'),fs.constants.R_OK|fs.constants.W_OK)
 const headers={Authorization:'Basic '+Buffer.from(c.user+':'+c.pass).toString('base64'),'x-relay-engine':engineKey(c)}
 for(const route of ['automation','dispatch']){
 const r=await fetch('http://127.0.0.1:'+Number(process.env.PORT||4318)+'/api/'+route,{headers,redirect:'error',signal:AbortSignal.timeout(6000)})
 check(r.ok&&!!(await r.json()),'回环鉴权 '+route)
 }
 check((process.env.PATROL_EFFORT||'low')==='low','当前环境推理强度 low')
 console.log('未调用 CLI。还须核对两个服务实际用户、环境变量和 Codex 登录。')
}catch(e){console.error('检查中止',e instanceof SyntaxError?'配置或接口格式异常':e.message);process.exitCode=1}
