import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
export function engineKey(cfg){return crypto.createHmac('sha256',cfg.sessionSecret).update('relay-engine-v3').digest('hex')}
export function clean(v){
 return String(v??'').replace(/\x1b\[[\d;]*m/g,'')
 .replace(/(?:sk-[\w-]+|(?:Bearer|Basic)\s+[^\s"']+|eyJ[\w-]+\.[\w.-]+)/gi,'[隐藏]')
 .replace(/((?:password|pass|authorization|cookie|token|secret|api[_-]?key|密码)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}]+)/ig,'$1[隐藏]')
 .replace(/https?:\/\/[^/\s]+:[^@\s]+@/g,'https://[隐藏]@')
 .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,'[隐藏]');
}
export function diagnose(dir,info){
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const day=new Date().toISOString().slice(0,10);
 for(const name of fs.readdirSync(dir)){
  if(!/^failure-\d{4}-\d\d-\d\d\.jsonl(?:\.1)?$/.test(name))continue;
  if(Date.now()-fs.statSync(path.join(dir,name)).mtimeMs>7*86400000)fs.unlinkSync(path.join(dir,name));
 }
 const f=path.join(dir,'failure-'+day+'.jsonl');
 if(fs.existsSync(f)&&fs.statSync(f).size>4194304)fs.renameSync(f,f+'.1');
 const safe=Object.fromEntries(Object.entries(info).map(([k,v])=>[k,typeof v==='string'?clean(v):v]));
 fs.appendFileSync(f,JSON.stringify({at:new Date().toISOString(),...safe})+'\n',{mode:0o600});
}
