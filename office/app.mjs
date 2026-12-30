import {mountOffice} from './office.mjs'
import {ANCHORS} from './anchors.mjs'
const $=q=>document.querySelector(q),app=$('#app'),modal=$('#drawer')
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const icons={logo:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M17.5 14v7 M14 17.5h7',office:'M3 21h18M5 21V4h10v17M15 10h4v11M8 8h4M8 12h4M8 16h4',board:'M3 4h18v16H3z M9 4v16M15 4v16',team:'M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M2 21v-2q0-5 7-5t7 5v2M17 5q6 4 0 7M18 15q4 1 4 6',review:'M6 4h12a2 2 0 0 1 2 2v15H4V6q0-2 2-2M9 2h6v4H9zM8 13l3 3 5-6',activity:'M3 12a9 9 0 1 0 3-7L3 8m0-6v6h6m3-1v6l4 2',plus:'M12 5v14M5 12h14',search:'M16 10a6 6 0 1 1-12 0 6 6 0 1 1 12 0M14 15l6 6',moon:'M20 15A9 9 0 0 1 9 3a9 9 0 1 0 11 12Z',sun:'M17 12a5 5 0 1 0-10 0 5 5 0 1 0 10 0M12 1v2m0 18v2M1 12h2m18 0h2M4 4l1 1m14 14 1 1M4 20l1-1M19 5l1-1',refresh:'M20 11a8 8 0 1 0-1 6M20 4v7h-7',exit:'M10 4H4v16h6m-1-8h12m-5-5 5 5-5 5',folder:'M2 5h7l3 3h10v12H2z',close:'M6 6l12 12M6 18L18 6',edit:'M4 16l13-13 4 4-13 13-5 1zM15 5l4 4',arrow:'M5 12h14m-6-6 6 6-6 6'}
const ic=k=>`<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${icons[k]}"/></svg>`
const btn=(a,label,id='',cl='')=>`<button type="button" class="${cl}" data-go="${a}" data-id="${esc(id)}">${label}</button>`
const nameOf={office:'办公室',board:'任务看板',team:'AI 工作员',review:'验收与提醒',activity:'操作记录'}
const status={frames:'待审帧',approved:'已批帧',todo:'待领取',doing:'进行中',review:'待主管验收',blocked:'卡住',need_user:'需人工',done:'已完成',active:'进行中',paused:'已暂停',working:'工作中',idle:'待命',rest:'休息'}
const pill=k=>`<span class="pill ${k}">${status[k]||'待命'}</span>`
const when=s=>s?new Date(s).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}):'暂无'
const empty=s=>`<div class="empty">${s}</div>`
const logo=`<div class="brand"><i>${ic('logo')}</i>多 AI 工作台</div>`
function toast(s){const e=$('#toast');(modal.open?modal:document.body).append(e);e.textContent=s;e.hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>e.hidden=true,4000)}
function personRow(w){return btn('person',`<i class="avatar" style="background-image:url('assets/${w.id}.png')"></i><div><b>${esc(w.name)}</b><small>${esc(w.current?.title||w.role||'工位 '+w.id.slice(4))}</small></div>${pill(w.status)}`,w.id,'person')}
const title=(text,extra='')=>`<div class="rowtitle"><h2>${text}</h2>${extra}</div>`
const types={misc:'其他任务',code:'代码',drama:'AI短剧'},url=new URL(location.href)
let control={paused:false,epoch:0},roster=[],project,projects=[],tasks=[],people=[],results=[],office,theme=localStorage.relayTheme||'day',view='office',filter='',q='',serial=0,toastTimer,busy=false
let key=url.searchParams.get('module')+':'+url.searchParams.get('projectId')
const uid=p=>p.module+':'+p.id
const enc=encodeURIComponent
const link=p=>'/'+p.module+'/?projectId='+enc(p.id)
const role=t=>t.claimedBy||t.assignedName||'公共池'
const order=['doing','need_user','blocked','review','todo','approved','frames','done']
const statusOf=t=>t.paused?'paused':t.verdict==='pass'?'done':t.status
const match=x=>String(x).toLowerCase().includes(q.trim().toLowerCase())
const actions=(...a)=>'<div class="actions">'+a.join('')+'</div>'
async function api(route,body){
 const r=await fetch(route,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'})
 if(r.status===401)location.href='/'
 const j=await r.json();if(!r.ok)throw Error(j.error||r.status);return j
}
const call=(action,b={})=>api('/'+project.module+'/workflow',{action,projectId:project.id,...b})
const supervisor=b=>api('/'+project.module+'/supervisor',{projectId:project.id,...b})
async function load(always=true){
 const id=++serial,[m,p]=key.split(':')
 const d=await api('/api/rooms'+(types[m]?'?module='+m+'&projectId='+enc(p):''))
 if(id!==serial||!always&&modal.open)return
 if(!d.project&&d.projects.length){
  key=uid(d.projects.find(x=>x.phase==='进行中')||d.projects.find(x=>x.phase==='待主管接管')||d.projects[0]);return load()
 }
 if(!always&&JSON.stringify(roster)===JSON.stringify(d.roster)&&control.epoch===d.control.epoch&&JSON.stringify([project,projects])===JSON.stringify([d.project,d.projects]))return
 control=d.control;project=d.project;projects=d.projects;roster=d.roster
 tasks=project?.tasks||project?.shots||[]
 if(project)history.replaceState({},'',location.pathname+'?module='+project.module+'&projectId='+enc(project.id))
 results=tasks.flatMap(t=>(t.files||[]).map(f=>({...f,t}))).sort((a,b)=>String(b.at).localeCompare(String(a.at)))
 const names=[...new Set(['CODEX',...roster,...tasks.filter(t=>statusOf(t)!=='done').slice().sort((a,b)=>order.indexOf(statusOf(a))-order.indexOf(statusOf(b))).map(role).filter(n=>n!=='公共池')])]
 people=Array.from({length:Math.max(10,names.length)},(_,i)=>{
  const name=names[i],mine=tasks.filter(t=>name&&role(t)===name),current=order.flatMap(k=>mine.filter(t=>statusOf(t)===k))[0]
  const id='desk'+String(i%10+1).padStart(2,'0')
  const status=!name?'rest':control.paused||project?.paused||!current||statusOf(current)==='done'?'idle':current.lease||current.status==='doing'?'working':['need_user','blocked'].includes(current.status)?'blocked':current.status==='review'?'review':'idle'
  return {id,deskId:id,name:name||'空闲工位 '+(i+1),current,mine,role:i===0?'技术主管':name?'AI 工作员':'待分配',task:current?.title||'暂无任务',status}
 })
 render()
}
function render(){
 office?.destroy();document.body.dataset.theme=theme
 const p=project
 app.innerHTML=`<div class="shell"><aside>${logo}<nav>${Object.entries(nameOf).map(([k,n])=>btn('nav',ic(k)+n,k,k===view?'active':'')).join('')}</nav>
 <div class="group"><h4>项目空间 ${btn('new',ic('plus'),'','icon')}</h4>
 ${projects.map(x=>btn('pick',ic('folder')+esc(x.name),uid(x),uid(x)===key?'active':'')).join('')}</div>
 <div class="end">${btn('guide','工作台使用说明')}${btn('home',ic('exit')+'返回工作类型')}</div></aside>
 <main><header><div class="crumb"><strong>${esc(p?.name||'项目办公室')}</strong></div><div class="tools"><label class="search">${ic('search')}<input id="q" type="search" placeholder="搜索本项目的任务、文件和工作员" value="${esc(q)}"></label>${btn('refresh',ic('refresh'),'','icon')}${btn('theme',ic(theme==='day'?'moon':'sun'),'','icon')}${btn('home','首页','','mobile')}</div></header>
 <div class="content"><div class="title"><div><h1>${nameOf[view]}</h1><div class="sync"><i></i><span id="conn">已同步</span> · ${esc(p?.phase||'暂无项目')} · ${tasks.filter(t=>statusOf(t)==='done').length} / ${tasks.length} 项已完成</div></div>
 ${actions(btn('staff','员工管理'),btn('master',control.paused?'开启自动工作':'暂停全部自动工作','',control.paused?'primary':''),p?.summary?btn('summary','下载汇总'):'',btn('new','新建项目'),p&&!p.closed&&p.phase!=='待老板验收'?btn('task',ic('plus')+'新建任务','','primary'):'')}</div>
 <div class="actions sub"><select id="project" aria-label="切换办公室">${projects.map(x=>'<option value="'+esc(uid(x))+'" '+(uid(x)===key?'selected':'')+'>'+esc(x.name)+'</option>').join('')}</select>
 ${p?btn('mode',modes[p.mode||'cli'])+(p.mode==='owner'?'':btn('brief','主管任务'))+(!p.closed?btn(p.paused?'resumeProject':p.supervisor.status==='blocked'?'resume':'pauseProject',p.paused||p.supervisor.status==='blocked'?'恢复项目':'暂停项目'):'')+btn('legacy','管理项目')+(p.phase==='待老板验收'?btn('closeProject','验收并完结','','primary'):''):''}</div>
 ${control.paused||p?.paused?'<p role="status" style="padding:12px 16px;border-radius:10px;background:#fff3da;color:#754300">'+(control.paused?'全站自动工作已暂停':'当前项目已暂停')+' · 仍接收已领任务的进度和文件，恢复后继续审核。</p>':''}<div id="body"></div></div></main></div>`
 $('#project').onchange=e=>go('pick',e.target.value)
 $('#q').oninput=e=>{q=e.target.value;draw()}
 draw()
}
function row(t){
 const label=t.paused?'手动暂停':t.execError?'等待重试':t.lease?'主管处理中':t.waiting?.length?'等待前置':t.feedback&&t.status==='todo'?'待返工':project.mode==='owner'&&t.status==='review'?'待老板验收':status[statusOf(t)]
 return btn('detail','<div><b>'+esc(t.title)+'</b><small>'+esc(role(t))+' · '+esc(t.step||t.id)+'</small></div><span class="pill '+esc(statusOf(t))+'">'+esc(label)+'</span>',t.id,'row')
}
function file(f){
 const src='/'+project.module+'/files/'+String(f.path).split('/').map(enc).join('/')
 const author=f.by==='CODEX'?'CODEX':f.author||f.t?.claimedBy||f.by||'项目资料'
 return '<a class="row delivery" download="'+esc(f.name)+'" href="'+esc(src)+'"><i>'+esc((f.name||'').split('.').at(-1).slice(0,5).toUpperCase())+'</i><div><b>'+esc(f.name)+'</b><small>'+esc(author)+' · '+esc(f.t?.title||'项目文件')+' · '+when(f.at)+(f.size?' · '+Math.ceil(f.size/1024)+' KB':'')+'</small></div><span>下载 ↓</span></a>'
}
const card=(h,body,extra='')=>'<section class="card recent">'+title(h,extra)+body+'</section>'
const logRow=l=>'<article><small>'+when(l.at)+' · '+esc(l.by||'工作台')+' · '+esc(l.title||'主管')+'</small>'+esc(l.note||l.status)+'</article>'
function draw(){
 office?.destroy();office=null
 const main=$('#body'),p=project
 if(!p){main.innerHTML=card('欢迎来到项目办公室',empty('创建第一个项目并填写主管总要求。')+btn('new','新建项目','','primary'));return}
 if(q){main.innerHTML=card('本项目搜索',tasks.filter(t=>match([t.title,role(t),t.id,t.step,t.desc,t.requirement])).map(row).join('')+results.filter(f=>match(f.name)).map(file).join('')||empty('未找到匹配项'));return}
 const stats=[['公开待领',tasks.filter(t=>!control.paused&&t.ready).length,'open'],['进行中',tasks.filter(t=>statusOf(t)==='doing').length,'doing'],['待审核',tasks.filter(t=>statusOf(t)==='review').length,'review'],['需人工',tasks.filter(t=>['frames','need_user'].includes(t.status)).length,'need_user']]
 const recent=tasks.slice().sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt)))
 const s=p.supervisor
 if(view==='office'){
 main.innerHTML=`<div class="grid"><div><section class="card room">${title('项目办公室',btn('theme',theme==='day'?'日间 · 切换夜景':'夜间 · 切换日景','','link'))}<div id="room"></div>
 <div class="stats">${stats.map(([n,v,k])=>btn('stat','<small>'+n+'</small><strong>'+v+'</strong>',k)).join('')}</div></section>
 ${card('项目成果 <small>'+results.length+' 个文件</small>',results.slice(0,5).map(file).join('')||empty('工作员和主管回传的文件将在这里显示'),btn('files','全部成果 →','','link'))}
 ${card('近期任务',recent.slice(0,6).map(row).join('')||empty('尚无任务'),btn('nav','任务看板 →','board','link'))}</div>
 <section class="card people">${title('项目团队','<small>'+people.filter(w=>w.status!=='rest').length+' 位成员</small>')}${people.slice(0,10).filter(w=>w.status!=='rest').map(personRow).join('')}${people.length>10?btn('nav','查看全部成员','team','link'):''}</section></div>`
 office=mountOffice($('#room'),{anchors:ANCHORS,workers:people.slice(0,10).filter(w=>w.status!=='rest'),theme,backgrounds:{day:'assets/office-day-v2.png',night:'assets/office-night-v2.png'},onSelect:id=>go('person',id)})
 }else if(view==='board'){
 const entries={all:'全部',open:'公共池',cli:'主管',todo:'待领取',doing:'进行中',review:'待审核',need_user:'需人工',blocked:'卡住',paused:'手动暂停',done:'已完成'}
 main.innerHTML=actions(...Object.entries(entries).map(([id,n])=>btn('stat',n,id,(filter||'all')===id?'primary':'')))+card('项目任务',tasks.filter(t=>!filter||filter==='all'||(filter==='open'?t.ready:filter==='cli'?role(t)==='CODEX':filter==='need_user'?['frames','need_user'].includes(t.status):statusOf(t)===filter)).map(row).join('')||empty('当前没有这类任务'))
 }else if(view==='team')main.innerHTML=actions(btn('staff','员工管理'))+card('本项目工作员',people.filter(w=>w.status!=='rest').map((w,i)=>personRow(w).replace('data-id="'+w.id+'"','data-id="'+i+'"')).join(''))
 else if(view==='review'){
 main.innerHTML=card((p.mode==='owner'?'老板直管项目 · ':'主管汇报 · ')+esc(p.phase),'<p>'+esc(p.mode==='owner'?s.requirement||'直接派单，由老板验收':s.plan||s.log.at(-1)?.note||'等待主管接管')+'</p>'+actions(p.mode==='owner'?btn('mode','项目管理'):btn('brief','查看总要求'),btn('files','查看成果'),btn('alerts','全部人工提醒')))+card('需要你处理',tasks.filter(t=>['need_user','frames'].includes(statusOf(t))||!t.paused&&(t.execError?.count>=3||t.status==='blocked'&&t.reworks>=2)).map(row).join('')||empty('暂时无需你处理'))+card(p.mode==='owner'?'老板验收与跟进':'主管验收与跟进',tasks.filter(t=>!t.paused&&!(t.reworks>=2&&t.status==='blocked')&&!(t.execError?.count>=3)&&(['blocked','review'].includes(t.status)||t.execError)).map(row).join('')||empty('暂无待主管处理的交付'))+card('任务结论',tasks.filter(t=>statusOf(t)==='done').map(t=>row(t)+'<p>'+esc(t.audit?.note||t.log?.at(-1)?.note)+'</p>').join('')||empty('尚无通过的任务'))
 }else main.innerHTML=card('项目记录',[...s.log,...tasks.flatMap(t=>(t.log||[]).map(l=>({...l,title:t.title})))].sort((a,b)=>String(b.at).localeCompare(String(a.at))).map(logRow).join('')||empty('暂无记录'),btn('monitor','主管运行记录','','link'))
}

function open(h,html,save,label='保存'){
 document.body.append($('#toast'))
 modal.innerHTML=title(esc(h),btn('cancel',ic('close'),'','icon'))+'<form>'+html+(save?'<button class="primary submit">'+esc(label)+'</button>':'')+'</form>'
 modal.querySelector('form').onsubmit=async e=>{e.preventDefault();if(!save||busy)return;busy=true;try{await save(new FormData(e.target));modal.close();await load();toast('已保存')}catch(err){toast(err.message)}finally{busy=false}}
 const ex=modal.querySelector('[name=executor]'),who=modal.querySelector('[name=who]')
 if(ex&&who){ex.onchange=()=>{who.disabled=ex.value==='cli';who.parentElement.hidden=who.disabled;if(who.disabled)who.value=''};ex.onchange()}
 if(!modal.open)modal.showModal()
}
modal.onclose=()=>{document.body.append($('#toast'));modal.replaceChildren()}
const field=(name,label,value='',rows=0)=>'<label>'+label+(rows?'<textarea name="'+name+'" rows="'+rows+'">'+esc(value)+'</textarea>':'<input name="'+name+'" value="'+esc(value)+'" required>')+'</label>'
const modes={cli:'CLI 主管项目',owner:'老板直管项目'}
const modeField=p=>'<label>管理方式'+select('mode',modes,p?.mode||'cli')+'</label>'
function select(name,values,selected){return '<select name="'+name+'">'+Object.entries(values).map(([v,n])=>'<option value="'+esc(v)+'" '+(v===selected?'selected':'')+'>'+esc(n)+'</option>').join('')+'</select>'}
const routing=t=>'<label>执行方式'+select('executor',project.shots||project.mode==='owner'?{worker:'AI 工作员'}:{cli:'主管亲自执行',worker:'AI 工作员'},t?.executor||(project.module==='code'?'cli':'worker'))+'</label><label>工作员姓名'+select('who',Object.fromEntries([['','公共池 · 未指定'],...roster.map(n=>[n,n])]),t?.assignedName)+'</label>'
function assignment(d){
 const executor=d.get('executor'),name=String(d.get('who')||'').trim()
 if(executor==='cli'&&name)throw Error('指定工作员时请选择 AI 工作员')
 return {executor,assignedName:name}
}
async function go(a,id){
 const p=project,t=tasks.find(t=>t.id===id),s=p?.supervisor
 if(a==='staff'){
  const list=await api('/api/staff')
  const rows=(names,action,label)=>names.map(n=>'<p>'+esc(n)+'　'+btn(action,label,n)+'</p>').join('')
  modal.dataset.revision=list.revision
  return open('员工管理 · 全工作台',field('name','新增员工姓名')+'<small>停用后不能接新单。原有任务和记录保留，未领专属单请手动改派。</small><h3>已启用</h3>'+rows(list.active,'disable','停用')+(list.disabled.length?'<h3>已停用</h3>'+rows(list.disabled,'restore','恢复'):''),d=>api('/api/staff',{action:'add',name:d.get('name'),revision:list.revision}),'添加员工')
 }
 if(a==='disable'||a==='restore'){
   if(!confirm((a==='disable'?'停用':'恢复')+id+'？'))return
   await api('/api/staff',{action:a,name:id,revision:Number(modal.dataset.revision)})
   modal.close();await load();return
 }
 if(a==='cancel')return modal.close()
 if(a==='home')return location.assign('/')
 if(a==='legacy')return location.assign(link(p))
 if(a==='refresh')return load()
 if(a==='pick'){key=id;view='office';q=filter='';return load()}
 if(a==='theme'){theme=theme==='day'?'night':'day';localStorage.relayTheme=theme;render();return}
 if(a==='nav'||a==='stat'){modal.close();q='';view=a==='nav'?id:'board';filter=a==='stat'?id:'';render();return}
 if(a==='mode')return open('项目管理',modeField(p)+field('goal','项目要求 · 直管可留空',s.requirement,5)+'<small>保存后暂停项目，请核对后手动恢复。</small>',p.closed?null:d=>call('mode',{mode:d.get('mode'),requirement:d.get('goal')}))
 if(a==='new')return open('新建项目',modeField()+'<label>工作类型'+select('type',types,p?.module)+'</label>'+field('name','项目名称')+field('goal','主管总要求 · 目标、范围、方向、交付和验收标准','',8)+'<small>直管项目无需主管总要求，创建后点恢复项目即可开工。</small>',async d=>{
  const mod=d.get('type'),r=await api('/'+mod+'/workflow',{action:'new',mode:d.get('mode'),name:d.get('name'),requirement:d.get('goal')})
  key=mod+':'+r.projectId;view='office';q=filter=''
 },'创建项目')
 if(a==='brief')return open(p.name,actions(p.closed?btn('reset','重开项目'):p.paused?btn('resumeProject','恢复项目'):['blocked','need_user'].includes(s.status)?btn('resume','恢复项目'):btn('pauseProject','暂停项目'),btn('legacy','原管理页'))+field('brief','主管总要求',s.requirement,9)+'<h3>执行计划</h3><p>'+esc(s.plan||'尚未生成')+'</p>'+(p.assets||[]).map(file).join('')+(p.references||[]).map(x=>'<details><summary>'+esc(x.title)+'</summary><p>'+esc(x.requirement)+'</p></details>').join(''),p.closed?null:d=>supervisor({requirement:d.get('brief')}))
 if(a==='task')return open('新建任务',field('title','任务名')+field('description','工作要求','',4)+field('accept','验收标准','',2)+(p.shots?'工作员镜头'+routing().replace('<option value="cli" >主管亲自执行</option>',''):routing())+'<h3>等待前置任务</h3>'+tasks.map(x=>'<label class="check"><input type="checkbox" name="dep" value="'+esc(x.id)+'">'+esc(x.title)+'</label>').join(''),async d=>{
  const v=d.get('description'),name=d.get('title')
  await api('/'+p.module+(p.shots?'/shot':'/task'),{projectId:p.id,title:name,requirement:v,desc:v,scene:v,accept:d.get('accept'),dependsOn:d.getAll('dep'),...assignment(d)})
 })
 if(a==='detail'&&t)return open(t.title,actions(pill(statusOf(t)),esc(role(t)))+'<p>'+esc(t.requirement||t.desc||t.scene)+'</p><b>验收标准</b><p>'+esc(t.accept||'详见主管总要求')+'</p><p>'+esc(t.feedback||t.audit?.note||t.needApproval?.note||'')+'</p>'+
 (t.execError?'<details><summary>执行异常</summary>'+esc(t.execError.message)+'</details>':'')+
 (t.dependsOn?.length?'<p>前置 · '+esc(t.dependsOn.map(k=>tasks.find(x=>x.id===k)?.title).join('、'))+'</p>':'')+
 actions(p.mode==='owner'&&t.status==='review'&&!t.paused&&!p.paused?btn('accept','验收通过',id,'primary'):'',p.mode!=='owner'&&!p.closed&&!t.paused&&!p.shots&&t.status==='blocked'&&!t.needApproval?btn('takeOver','转交 CLI 修复',id):'',!p.closed&&t.status!=='done'?btn(t.paused?'resumeTask':'pauseTask',t.paused?'恢复任务':'暂停任务',id):'',!p.closed&&t.status==='todo'?btn('assign','调整分配',id):'',!p.closed&&['need_user','blocked'].includes(t.status)?btn('resolve','已处理，继续原单',id):'',!p.closed&&['done','review'].includes(t.status)?btn('return','退回原单',id):'',btn('legacy','管理 / 上传'))+
 (t.files||[]).map(f=>file({...f,t})).join('')+(t.log||[]).slice().reverse().map(logRow).join(''))
 if(a==='assign')return open('指定执行者',routing(t),d=>call('assignName',{taskId:id,...assignment(d)}))
 if(a==='return'||a==='resolve')return open(a==='return'?'退回原工作员':'确认已处理',field('note','处理说明或修改意见'),d=>call(a==='return'?'reopen':'resumeItem',{taskId:id,note:d.get('note')}))
 if(a==='person'){
  const w=people.find(x=>x.id===id)||people[Number(id)]
  return open(w.name,w.mine.map(row).join('')||empty('该工位暂无任务'))
 }
 if(a==='summary'){
 const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([p.summary],{type:'text/markdown;charset=utf-8'}));a.download=p.name+'-验收汇总.md';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);return
}
 if(a==='files')return open('项目成果 · '+results.length+' 份',results.map(file).join('')||empty('暂无回传文件'))
 if(a==='guide')return open('工作台使用说明','<p>每个项目独立显示任务、团队及成果。代发 AI 只创建项目和填写总要求。主管接管后自行研发，指定员工做连续任务，其他工作进入公共池。点击工位可查看该成员的任务。</p><p>需要干预时到验收与提醒。所有工作通过后，由你最终验收或退回原单。</p>'+btn('home','工作类型与接入指南'))
 if(a==='alerts'){const r=await api('/approvals');return open('全部人工提醒',r.items.map(x=>logRow({...x,title:x.projectName+' · '+x.title})).join('')||empty('暂无人工提醒'))}
 if(a==='monitor'){const r=await api('/api/monitor');return open('主管运行记录',r.runs.map(x=>'<details><summary>'+when(x.at)+' · '+esc(x.result)+'</summary><p>'+esc([...x.items,...x.details].join('\n'))+'</p><small>'+x.seconds+' 秒 · Token '+(x.usage?x.usage.input_tokens+' 入 / '+x.usage.output_tokens+' 出':'未报告')+'</small></details>').join('')||empty('暂无记录'))}
 if(a==='accept'){if(!confirm('确认此项通过？'))return;await call('accept',{taskId:id,version:p.planVersion})}
 else if(a==='takeOver'){if(!confirm('保留已有文件并转交 CLI 修复？'))return;await call(a,{taskId:id})}
 else if(a==='master'){
   if(!confirm(control.paused?'恢复自动工作？单独暂停的项目和任务保持不变。':'暂停全站自动派单、领单和验收？外部已启动的工作仍可回传。'))return
   await api('/api/automation',{paused:!control.paused,epoch:control.epoch})
 }
 else if(['pauseProject','resumeProject','pauseTask','resumeTask'].includes(a)){
   if(!confirm('确认'+(a.startsWith('pause')?'暂停':'恢复')+(a.endsWith('Task')?'此任务':'本项目')+'？'))return
   await call(a,{taskId:id})
 }
 else if(a==='closeProject'){if(!confirm('已核实项目成果，确认完结并停止巡检？'))return;await call('close',{version:p.planVersion})}
 else if(['pause','reset','resume'].includes(a)){if(!confirm('确认更改项目状态？'))return;await supervisor(a==='reset'?{reset:true}:{status:a==='pause'?'blocked':'doing',note:'老板 更新项目状态'})}
 else return
 modal.close();await load()
}
document.addEventListener('click',async e=>{const b=e.target.closest('[data-go]');if(!b||busy)return;b.disabled=true;try{await go(b.dataset.go,b.dataset.id)}catch(err){toast(err.message)}finally{b.disabled=false}})
load().catch(e=>toast(e.message))
setInterval(()=>{if(!document.hidden&&!modal.open&&!q&&!busy&&!document.activeElement.matches('input,select'))load(false).catch(()=>{if($('#conn'))$('#conn').textContent='正在重连'})},15000)


