(()=>{
const mod=location.pathname.split('/')[1]||'home', el=(tag,text,root)=>{const e=document.createElement(tag);if(text!=null)e.textContent=text;root?.append(e);return e};
const tm=s=>s?new Date(s).toLocaleString('zh-CN'):'—';
const button=(root,label,fn)=>{const b=el('button',label,root);b.type='button';b.onclick=async()=>{b.disabled=true;try{await fn()}catch(e){alert(e.message)}finally{b.disabled=false}};return b};
const panel=el('dialog',null,document.body);panel.id='wfPanel';
el('style',`#wfPanel{width:min(860px,90vw);max-height:84vh;overflow:auto;background:#111923;color:#dfe9f7;border:1px solid #394a60;border-radius:16px;padding:24px;font:14px/1.65 system-ui}#wfPanel::backdrop{background:#010812ac}#wfPanel section{display:block;padding:13px 0;border-bottom:1px solid #2a394d}#wfPanel p{white-space:pre-wrap;overflow-wrap:anywhere;color:#adc0d8;margin:4px 0}#wfPanel button,header .wfOpen,#wfPanel input:not([type=checkbox]){background:#23344a;border:1px solid #435b78;border-radius:7px;color:#eaf3ff;padding:6px 11px;margin:4px 6px 4px 0;cursor:pointer}#wfPanel b{color:#89cbff}#wfPanel label{display:block}#wfPanel h2{font-size:19px;margin:10px 0}header{flex-wrap:wrap}header select{max-width:min(350px,65vw)}`,document.head);
async function api(url,body){
 const r=await fetch(url,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'});
 const d=await r.json();if(!r.ok)throw Error(d.error||r.status);return d
}
const monitor=()=>api('/api/monitor');
if(mod==='home'){
 const root=document.querySelector('.foot');
 monitor().then(({projects})=>{const row=el('div');root.before(row);row.style.cssText='display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin:20px auto';
 for(const p of projects){const a=el('a',p.name+' · '+p.phase+' '+p.done+'/'+p.total,row);a.href='/'+p.module+'/?projectId='+encodeURIComponent(p.id);a.style.cssText='background:#182330;color:#bddaff;padding:8px 13px;border-radius:8px;text-decoration:none'}});return;
}
const header=document.querySelector('header');
const selected=()=>mod==='misc'?S.projectId:curProj?.id;
const nav=id=>location.assign('?projectId='+encodeURIComponent(id));
if(mod==='misc'){
 const sel=document.getElementById('wfSelect');sel.onchange=()=>nav(sel.value);
 for(const [action,title] of [['new','＋新项目'],['rename','改名']]){
 const b=button(header,title,async()=>{const name=prompt('请输入项目名称');if(name?.trim())nav((await api('workflow',{action,name,projectId:selected()})).projectId)});sel.after(b)}
}
if(mod!=='api')button(header,'项目办公室',()=>location.assign('/api/office/?module='+mod+'&projectId='+encodeURIComponent(selected()))).className='wfOpen';
const trigger=button(header,mod==='api'?'主管运行记录':'项目进度 · 公共池',show);trigger.className='wfOpen';header.children[1].after(trigger);
async function show(){
 const {workers,runs}=await monitor();
 panel.replaceChildren();if(!panel.open)panel.showModal();
 const close=button(panel,'关闭',()=>panel.close());close.style.float='right';
 button(panel,'刷新',show);
 if(mod!=='api'){
 const projectId=selected(),data=await api('state.json'),p=data.projects.find(x=>x.id===projectId);
 if(!p)throw Error('请先选择项目');
 const tasks=p.tasks||p.shots||[],s=p.supervisor;
 const refresh=async()=>{await load();await show()};
 const send=async(url,body)=>{await api(url,{...body,projectId});await refresh()};
 el('h2',p.name+' · '+p.phase,panel);el('b','主管任务 · CODEX CLI',panel);
 el('p',s.requirement||'未填写总要求，不启动自动派单。',panel);
 el('p',s.plan||s.log?.at(-1)?.note||'暂无主管进展',panel);
 for(const ref of p.references||[]){const box=el('details',null,panel);el('summary','项目资料 · '+ref.title,box);el('p',ref.requirement,box)}
 if(p.closed)button(panel,'重开项目',()=>confirm('明确重开这个项目？已完成子任务仍保持完成。')&&send('supervisor',{reset:true}));
 else if(tasks.length&&p.phase==='待老板验收')button(panel,'整体验收并完结',()=>confirm('确认已核实全部成果？待验收子单将全部标记完成，停止巡检。')&&send('workflow',{action:'close',version:p.planVersion}));
 el('h2','AI 工作员子任务 · 可领 '+tasks.filter(t=>t.ready).length+' / 共 '+tasks.length,panel);
 const input=el('input',null,panel);input.placeholder='工作员名称';input.value=sessionStorage.wfName||'';
 function worker(){const w=input.value.trim();if(!w)throw Error('请输入工作员名称');sessionStorage.wfName=w;return w}
 if(!p.closed)button(panel,'领取下一单',async()=>{const d=await api('claim-next',{projectId,worker:worker()});if(!d.task&&!d.shot)alert(d.message);await refresh()});
 const box=el('div',null,panel);
 button(panel,'只看可领',()=>draw(tasks.filter(t=>t.ready)));button(panel,'继续本人任务',()=>draw(tasks.filter(t=>t.claimedBy===worker()&&['doing','blocked','need_user'].includes(t.status))));button(panel,'全部',()=>draw(tasks));panel.append(box);
 function draw(list){
 box.replaceChildren();if(!list.length)el('p','当前没有符合条件的子任务。',box);
 const names={todo:'待做',review:'待验收',done:'已完成',doing:'在做',blocked:'暂停',need_user:'需人工',frames:'待确认画面',approved:'已批准'};
 for(const t of list){
 const row=el('section',null,box),taskId=t.id;
 el('b',(t.claimable&&t.assignedName?'专属 · '+t.assignedName:t.ready?'可领取':t.waiting?.length?'等待前置':names[t.status])+' · '+t.title+' '+(t.claimedBy||t.assignedName||''),row);
 el('p',taskId+'　'+(t.dependsOn?.length?'前置 '+t.dependsOn.map(id=>tasks.find(x=>x.id===id)?.title||id).join('、'):'独立任务')+'　返工 '+(t.reworks||0)+' 次',row);
 el('p',t.log?.at(-1)?.note||'',row);
 button(row,'查看详情 / 上传',()=>{if(mod==='misc')pickTask(t.id);else if(mod==='code'){curTask=curProj.tasks.find(x=>x.id===taskId);curWorker=null;render()}else{curShot=curProj.shots.find(x=>x.id===taskId);render()}panel.close()});
 if(p.closed)continue;
 if(t.status==='todo'){
 const dep=el('details',null,row);el('summary','设置前置任务',dep);
 for(const other of tasks.filter(x=>x.id!==taskId)){const l=el('label',null,dep),c=el('input',null,l);c.type='checkbox';c.value=other.id;c.checked=t.dependsOn?.includes(other.id)||false;l.append(other.title)}
 button(dep,'保存依赖',()=>send('workflow',{action:'deps',taskId,dependsOn:[...dep.querySelectorAll(':checked')].map(x=>x.value)}));
 }
 if(t.status==='doing')for(const [label,status] of [['保存进展','doing'],['暂停','blocked'],['需人工','need_user']])button(row,label,()=>{const note=prompt('填写进展、原因或处理步骤');if(note?.trim())return send('status',{worker:worker(),taskId,status,note})});
 if(['doing','blocked'].includes(t.status)&&t.claimedBy)button(row,'释放交接',()=>confirm('保留已传文件并放回公共池？')&&send('claim-release',{taskId,worker:worker()}));
 if(['review','need_user','blocked','done'].includes(t.status))button(row,'原单重开',()=>{const note=prompt('确认重开，填写原因');if(note?.trim())return send('workflow',{action:'reopen',taskId,note})});
 }}
 draw(tasks);
 }
 el('h2','工作员最近巡检',panel);el('p',workers.map(w=>w.name+' · '+tm(w.at)).join('\n')||'暂无记录',panel);
 el('h2','主管运行记录',panel);if(!runs.length)el('p','等待首次巡检',panel);
 if(runs[0])el('p','预计下一轮 '+tm(runs[0].next),panel);
 for(const r of runs.slice(0,12)){const row=el('section',null,panel);el('b',tm(r.at)+' · '+r.result,row);el('p',[r.model,r.effort,r.seconds+' 秒',r.usage?'Token 入 '+r.usage.input_tokens+' / 出 '+r.usage.output_tokens:'用量未报告'].join(' · '),row);el('p',[...r.items,...r.details].join('\n'),row)}
}
})();
