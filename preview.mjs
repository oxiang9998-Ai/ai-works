import fs from 'node:fs';
import path from 'node:path';
import {inflateRawSync,crc32} from 'node:zlib';
const text=name=>/\.(md|txt|log|csv|jsonl?|html?|css|[mc]?js|tsx?|jsx|py|go|rs|diff|patch|srt)$/i.test(name)&&!/(^|\/)(\.|node_modules\/|vendor\/|credentials|config\.json|auth\.json|secrets?)/i.test(name);
function clean(buf){return buf.toString('utf8').replace(/(?:sk-[a-zA-Z0-9_-]{12,}|(?:api[_-]?key|password|authorization|token|secret)["']?\s*[:=]\s*[^\r\n,]+)/ig,'[已隐藏]')}
export function zipText(b,limit=6000){
 let z=b.length-22;
 while(z>=0&&z>=b.length-65557&&b.readUInt32LE(z)!==0x06054b50)z--;
 if(z<0||z<b.length-65557)throw Error('无有效目录');
 let at=b.readUInt32LE(z+16),out='',expanded=0;
 for(let i=0;i<Math.min(500,b.readUInt16LE(z+10))&&out.length<limit;i++){
  const pos=at;if(pos+46>z||b.readUInt32LE(pos)!==0x02014b50)break;
  const u=n=>b.readUInt16LE(pos+n),v=n=>b.readUInt32LE(pos+n);
  const name=b.toString('utf8',pos+46,pos+46+u(28)).replaceAll('\\','/');
  at+=46+u(28)+u(30)+u(32);
  if(!text(name)||/^\//.test(name)||name.includes('..')||/[:\0]/.test(name)||u(8)&1||![0,8].includes(u(10))||v(24)>512000||v(20)>600000||(v(38)>>>28)===10)continue;
  const l=v(42);if(l+30>z||b.readUInt32LE(l)!==0x04034b50)continue;
  const start=l+30+b.readUInt16LE(l+26)+b.readUInt16LE(l+28);
  if(start+v(20)>z||(expanded+=v(24))>2500000)break;
  const raw=b.subarray(start,start+v(20));
  const data=u(10)===8?inflateRawSync(raw,{maxOutputLength:Math.max(1,v(24))}):raw;
  if(data.length!==v(24)||crc32(data)!==v(16))continue;
  out+='\n['+name+'] '+clean(data).slice(0,2000);
 }
 return out.slice(0,limit)||'未找到可预览的文本';
}
export function preview(root,t){
 let budget=14000,zipBudget=64000000;
 const seen=new Set(),out=[];
 const files=[...t.files||[]].reverse().sort((a,b)=>Number(/\.zip$/i.test(a.name))-Number(/\.zip$/i.test(b.name)));
 for(const f of files){
  if(!budget||seen.has(f.name)||out.length>=12)continue;
  const zip=/\.zip$/i.test(f.name);
  if(!zip&&!text(f.name))continue;
  seen.add(f.name);
  try{
   if(!/^uploads\/[^:]+$/.test(f.path)||f.path.includes('..'))throw Error('路径不符合预览范围');
   const file=fs.realpathSync(path.join(root,f.path));
   if(!file.startsWith(fs.realpathSync(path.join(root,'uploads'))+path.sep))throw Error('越界');
   const size=fs.statSync(file).size;
   if(zip?size>zipBudget:size>1500000)throw Error('超过预览上限');
   if(zip)zipBudget-=size;
   const b=fs.readFileSync(file),content=(zip?zipText(b):clean(b).slice(0,4000)).slice(0,budget);
   out.push({file:f.name,content,partial:zip||content.length<clean(b.subarray(0,20000)).length});budget-=content.length;
  }catch(e){out.push({file:f.name,partial:true,reason:'未能安全读取或超过上限'})}
 }
 return out;
}
