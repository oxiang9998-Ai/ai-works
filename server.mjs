// AI工作员 接力工作台 — 零依赖 Node 服务 (账号登录 + 短剧/代码/API/其他任务 四个模块)
// 用法: node server.mjs [端口]   默认 4318
// 登录账号密码在 config.json 的 user / pass 里; 不配置则不需要登录。
// 代码工作台: 项目里有 workers(AI工作员) 和 tasks(工作任务), tasks[].assignee 指向工作员 id,
//            支持多个 AI工作员并行: /claim 认领自己的下一个任务, /status 与 /upload 会核对归属。
// 模型接口 (/api/): 三种接入 —— API (服务端转发到 config.json 里 api.base 的 OpenAI 兼容接口, key 只留在服务器),
//            CLI (可选命令行扩展) 和 MCP (MCP 服务登记); 对话/登记都存 data/api-state.json。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { exec, spawn } from 'node:child_process';

import * as wf from './workflow.mjs';
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(ROOT, 'data');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const PORT = Number(process.argv[2] || process.env.PORT || 4318);
const HOST = process.env.HOST || '127.0.0.1'; // 默认只听本机, 服务器上靠 Caddy/Nginx 反代; 想用 IP 直连测试设 HOST=0.0.0.0

fs.mkdirSync(path.join(DATA, 'assets'), { recursive: true });
fs.mkdirSync(path.join(DATA, 'uploads'), { recursive: true });

// ---- 配置: 暗号 token + 登录账号 + 会话密钥, 缺的自动生成 ----
let config = {};
try { config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch(e) {if(e.code!=='ENOENT'||HOST!=='127.0.0.1')throw Error('config.json 读取失败，已停止启动，未覆盖配置')}
let dirty = false;
if (!config.token) { config.token = crypto.randomBytes(9).toString('hex'); dirty = true; }
if (!config.sessionSecret) { config.sessionSecret = crypto.randomBytes(32).toString('hex'); dirty = true; }
if (dirty) fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 });
const TOKEN = config.token;

// ---- 登录 ----
const AUTH_USER = String(config.user || '');
const AUTH_PASS = String(config.pass || '');
const AUTH_ON = !!(AUTH_USER && AUTH_PASS);
if(!AUTH_ON&&(HOST!=='127.0.0.1'||AUTH_USER||AUTH_PASS))throw Error('登录配置缺失或不完整，请检查 config.json');
const SESSION_SECRET = config.sessionSecret;
const SESSION_TTL = 30 * 24 * 3600 * 1000; // 30 天
const COOKIE = 'mw_sess';

const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const safeEq = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

function signSession(u) {
  const payload = Buffer.from(JSON.stringify({ u, exp: Date.now() + SESSION_TTL })).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function verifySession(v) {
  if (!v || !v.includes('.')) return false;
  const i = v.lastIndexOf('.');
  const payload = v.slice(0, i), sig = v.slice(i + 1);
  const expect = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  if (!safeEq(sig, expect)) return false;
  try {
    const d = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return d.u === AUTH_USER && d.exp > Date.now();
  } catch { return false; }
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch {} }
  }
  return out;
}
function checkBasic(req) {
  const m = /^Basic\s+(\S+)$/i.exec(req.headers.authorization || '');
  if (!m) return false;
  let d = '';
  try { d = Buffer.from(m[1], 'base64').toString('utf8'); } catch { return false; }
  const i = d.indexOf(':');
  if (i < 0) return false;
  return safeEq(d.slice(0, i), AUTH_USER) && safeEq(d.slice(i + 1), AUTH_PASS);
}
const isHttps = req => !!(req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https');
const isAuthed = req => !AUTH_ON || verifySession(parseCookies(req)[COOKIE]) || checkBasic(req);
const cookieHeader = (req, val, maxAge) =>
  `${COOKIE}=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;

// 简单防爆破: 同一 IP 10 分钟内失败 10 次就暂时锁住
const fails = new Map();
function tooMany(ip) {
  const f = fails.get(ip);
  if (!f) return false;
  if (Date.now() - f.at > 10 * 60 * 1000) { fails.delete(ip); return false; }
  return f.n >= 10;
}
function noteFail(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.at > 10 * 60 * 1000) fails.set(ip, { n: 1, at: Date.now() }); else f.n++;
}
const clientIp = req => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';

// ---- 状态 (drama=短剧 state.json, code=代码 code-state.json) ----
const STATE_FILES = { drama: 'state.json', code: 'code-state.json' };
const ITEMS_KEY = { drama: 'shots', code: 'tasks' };       // 镜头 / 任务
const ITEM_ID_KEYS = ['shotId', 'taskId'];
const statePath = kind => path.join(DATA, STATE_FILES[kind]);
const SUP_STATUS = ['idle', 'doing', 'done', 'blocked', 'need_user'];
const SUP_VALUES_HINT = 'idle(待领) / doing(进行中) / done(已完成) / blocked(临时中断) / need_user(需人介入)';
// 主管任务: 每个短剧/代码项目一个, 其他任务板块全局一个; 用户写总要求, CODEX 领取后拆子任务安排下去
function normSupervisor(s) {
  const o = (s && typeof s === 'object') ? s : {};
  const out = {
    title: '主管任务', plannedIntent:o.plannedIntent||'',plan:o.plan||'', lastPlan:o.lastPlan||'', epoch:o.epoch||0, reopened:!!o.reopened,
    requirement: String(o.requirement || ''),
    status: SUP_STATUS.includes(o.status) ? o.status : 'idle',
    claimedBy: String(o.claimedBy || '').slice(0, 40),
    claimedAt: String(o.claimedAt || ''),
    log: Array.isArray(o.log) ? o.log.slice(-100) : [],
    updatedAt: String(o.updatedAt || ''),
  };
  if (o.needApproval && typeof o.needApproval === 'object') out.needApproval = o.needApproval;
  return out;
}
function applySupervisorUpdate(sup, body, now) {
  const by = String(body.by || body.worker || body.ai || body.name || '').trim().slice(0, 40);
  if(sup.status==='done'&&!body.reset)wf.fail('项目已完结，请先重开');
  if (body.reset === true) {
    sup.epoch++;sup.reopened=true;sup.lastPlan='';sup.plan='';
    sup.claimedBy = ''; sup.claimedAt = ''; sup.status = 'idle'; delete sup.needApproval;
    sup.log.push({ at: now, status: 'idle', note: '重置为待领' });
  }
  if (body.requirement !== undefined && body.requirement !== null) sup.requirement = String(body.requirement).slice(0, 20000);
  if (body.status !== undefined) {
    const st = String(body.status);
    if (SUP_STATUS.includes(st)) {
      sup.status = st;
      sup.log.push({ at: now, status: st, note: '状态改为 ' + st, ...(by ? { by } : {}) });
      if (st === 'need_user') sup.needApproval = { at: now, note: String(body.note || '').slice(0, 500), ...(by ? { by } : {}) };
      else delete sup.needApproval;
    }
  }
  if (body.note !== undefined && String(body.note).trim()) {
    const note = String(body.note).trim().slice(0, 2000);
    sup.log.push({ at: now, status: sup.status, note, ...(by ? { by } : {}) });
    if (/\[NEED_APPROVAL\]/i.test(note)) { sup.needApproval = { at: now, note: note.slice(0, 500), ...(by ? { by } : {}) }; sup.status = 'need_user'; }
    else if (body.status && body.status !== 'blocked' && body.status !== 'need_user') delete sup.needApproval;
  }
  if (body.requirement !== undefined || body.note !== undefined || body.status !== undefined || body.reset === true) sup.updatedAt = now;
  if (sup.log.length > 100) sup.log = sup.log.slice(-100);
  return sup;
}
function applySupervisorClaim(sup, body, now) {
  const by = String(body.by || body.worker || body.name || body.ai || 'CODEX').trim().slice(0, 40) || 'CODEX';
  if(by!=='CODEX'||['need_user','blocked'].includes(sup.status))wf.fail('仅允许 CODEX 主管领取未暂停的项目');
  if (sup.status === 'done') return { error: '主管任务已完成；要继续请先在页面点「重置为待领」', code: 409, by };
  if ((sup.status === 'doing' || sup.status === 'blocked') && sup.claimedBy && sup.claimedBy !== by) return { error: '主管任务已被「' + sup.claimedBy + '」领取' + (sup.status === 'blocked' ? '（当前卡住，等用户处理）' : '') + '，不要重复领', code: 409, by };
  const already = sup.status === 'doing' && sup.claimedBy === by;
  if (!already) {
    sup.claimedBy = by; sup.claimedAt = now; sup.status = 'doing'; delete sup.needApproval;
    sup.log.push({ at: now, status: 'doing', note: '主管任务被「' + by + '」领取', by });
    sup.updatedAt = now;
  }
  return { already, by };
}
function supervisorCtx(kind, data, projectId) {
  if (kind === 'misc') {
    return {
      tasks: data.tasks.map(t => ({ id: t.id, title: t.title, status: t.status, claimedBy: t.claimedBy || '', requirement: (t.requirement || '').slice(0, 500) })),
      workers: data.workers.map(w => ({ id: w.id, name: w.name })),
    };
  }
  const proj = data.projects.find(p => p.id === projectId);
  if (!proj) return null;
  if (kind === 'code') {
    const wn = id => { const w = (proj.workers || []).find(x => x.id === id); return w ? w.name : (id || ''); };
    return {
      project: { id: proj.id, name: proj.name, repo: proj.repo || '', rules: proj.rules || '' },
      workers: (proj.workers || []).map(w => ({ id: w.id, name: w.name, role: w.role || '' })),
      tasks: (proj.tasks || []).map(t => ({ id: t.id, title: t.title, status: t.status, assignee: t.assignee || '', assigneeName: wn(t.assignee), claimedBy: t.claimedBy || '', scope: t.scope || '' })),
    };
  }
  return {
    project: { id: proj.id, name: proj.name, rules: proj.rules || '' },
    shots: (proj.shots || []).map(s => ({ id: s.id, title: s.title, status: s.status, claimedBy: s.claimedBy || '' })),
  };
}

function normalize(kind, d) {
  if (!Array.isArray(d.projects)) d.projects = [];
  const key = ITEMS_KEY[kind];
  for (const p of d.projects) {
    p.supervisor = normSupervisor(p.supervisor);
    if (kind === 'code') {
      if (!Array.isArray(p.workers)) p.workers = [];
      if (!Array.isArray(p.tasks)) p.tasks = [];
      if (!Array.isArray(p.assets)) p.assets = [];
      for (const t of p.tasks) {
        if (typeof t.assignee !== 'string') t.assignee = '';
        t.files = t.files || []; t.log = t.log || [];
      }
    }
    for (const it of (p[key] || [])) {
      if (typeof it.claimedBy !== 'string') it.claimedBy = '';
      if (typeof it.claimedAt !== 'string') it.claimedAt = '';
    }
  }
  return d;
}
function loadState(kind) {
  try { return normalize(kind, JSON.parse(fs.readFileSync(statePath(kind), 'utf8'))); }
  catch(e) { if(e.code==='ENOENT')return { projects: [] };throw e }
}
function writeAtomic(file,value){const temp=file+'.new';fs.writeFileSync(temp,JSON.stringify(value,null,2),{mode:0o600});fs.renameSync(temp,file)}
function saveState(kind, s) { writeAtomic(statePath(kind),s) }
for (const kind of Object.keys(STATE_FILES)) if (!fs.existsSync(statePath(kind))) saveState(kind, { projects: [] });

// 界面保存时合并, 防止打开着的旧页面覆盖 AI工作员 刚传回的进度/文件:
// 项目/任务(镜头)的增删和文字以界面为准; 状态/文件/记录/归属(assignee)以服务器最新为准
// (分配工作员走 /assign 接口, 状态按钮走 /status 接口)。
function mergeState(kind, incoming) {
  // (api 模块的对话不走这里)
  const key = ITEMS_KEY[kind];
  const cur = loadState(kind);
  for (const proj of incoming.projects) {
    const old = cur.projects.find(p => p.id === proj.id);
    if (!old) continue;
    proj.mode=old.mode;proj.paused=!!old.paused;proj.gateEpoch=old.gateEpoch; if(wf.closed(old)||wf.complete(old)){Object.assign(proj,old);continue}
    // 主管任务 / 领用员工 只由 /supervisor* /claim* 接口写入, 页面保存时以服务器最新为准
    proj.supervisor = old.supervisor ? normSupervisor(old.supervisor) : normSupervisor(null);
    const seen = new Set((proj.assets || []).map(a => a.path));
    proj.assets = [...(proj.assets || []), ...(old.assets || []).filter(a => !seen.has(a.path))];
    const workerIds = new Set((proj.workers || []).map(w => w.id));
    for (const w of (proj.workers || [])) { // 额度(w.quota)只由 /worker-quota 写入, 页面保存时保留服务器上的最新值
      const ow = (old.workers || []).find(x => x.id === w.id);
      if (ow && ow.quota) w.quota = ow.quota;
    }
    for (const it of proj[key] || []) {
      const oi = (old[key] || []).find(x => x.id === it.id);
      if (!oi) continue;
      for(const k of ['paused','dependsOn','revision','step','reworks','audit','needApproval','assignedName','executor','testRequired','lease','execError','lastUsage','feedback','priorFiles']){if(k in oi)it[k]=oi[k];else delete it[k]}
      it.status = oi.status; it.files = oi.files || []; it.log = oi.log || [];
      if (oi.claimedBy) { it.claimedBy = oi.claimedBy; it.claimedAt = oi.claimedAt || ''; } else { delete it.claimedBy; delete it.claimedAt; }
      if (kind === 'code') {
        const a = oi.assignee || '';
        it.assignee = (a && workerIds.has(a)) ? a : '';
      }
    }
    // 主管 CODEX 通过 /task /shot 接口新建的镜头/任务: 旧页面保存时不能把它们冲掉 (页面删除走 /task-delete /shot-delete)
    if (!Array.isArray(proj[key])) proj[key] = [];
    const seenItems = new Set(proj[key].map(x => x && x.id));
    for (const oi of (old[key] || [])) if (oi && oi.id && !seenItems.has(oi.id)) proj[key].push(oi);
    // 主管通过 /code/task 填 assignee 名字时自动建的工作员: 旧页面保存同样保留 (页面删除走 /code/worker-delete)
    if (kind === 'code') {
      if (!Array.isArray(proj.workers)) proj.workers = [];
      const seenW = new Set(proj.workers.map(w => w && w.id));
      for (const ow of (old.workers || [])) if (ow && ow.id && !seenW.has(ow.id)) proj.workers.push(ow);
    }
  }
  return incoming;
}

const MIME = { '.html':'text/html; charset=utf-8', '.json':'application/json; charset=utf-8',
  '.md':'text/markdown; charset=utf-8', '.txt':'text/plain; charset=utf-8',
  '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.png':'image/png', '.webp':'image/webp',
  '.gif':'image/gif', '.mp4':'video/mp4', '.mov':'video/quicktime', '.webm':'video/webm',
  '.mp3':'audio/mpeg', '.wav':'audio/wav' };

function send(res, code, body, type = 'text/plain; charset=utf-8', headers = {}) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
function sendJson(res, code, obj, headers = {}) { send(res, code, JSON.stringify(obj, null, 2), MIME['.json'], headers); }
function readBody(req, limit = 200 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('文件太大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const safeName = s => String(s || 'file').replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_').slice(0, 120);

// 兼容旧地址: 根路径下的短剧接口 (以前页面就在根路径)
const LEGACY_ROOT_PATHS = new Set(['guide', 'state.json', 'status', 'asset-delete', 'upload', 'files', 'login', 'logout', 'approvals']);

function readPage(file) { return fs.readFileSync(path.join(ROOT, file), 'utf8'); }
function injectAuth(html) {
  // 登录信息由服务器注入, 页面源码里不写死账号密码
  const authInfo = AUTH_ON ? JSON.stringify({ user: AUTH_USER, pass: AUTH_PASS }).replace(/</g, '\\u003c') : 'null';
  return html.replace('__MW_AUTH__', authInfo);
}
function renderGuide(kind, base, req) {
  const host = req.headers.host || `127.0.0.1:${PORT}`;
  const proto = req.headers['x-forwarded-proto'] || 'http';
  const file = kind === 'code' ? 'CODE_GUIDE.md' : 'GUIDE.md';
  const src = fs.existsSync(path.join(ROOT, file)) ? readPage(file) : '# 说明文件缺失: ' + file;
  return src
    .replaceAll('{{BASE}}', `${proto}://${host}${base}`)
    .replaceAll('{{USER}}', AUTH_USER)
    .replaceAll('{{PASS}}', AUTH_PASS);
}

// ---- 模型接口 (api 模块): API 对话框 + CLI 工具登记 + MCP 服务登记, 存 data/api-state.json ----
// API 密钥只在服务器 config.json 的 api.providers[*].key 里, 永远不发给浏览器.
// 页面: /api/ (模型接口: API / CLI / MCP 三个标签); 给 AI 直接调用: POST /api/ask (非流式 JSON), POST /api/chat (SSE),
//       登记 CLI / MCP: POST /api/cli, /api/mcp; 说明: GET /api/guide
const API_FILE = path.join(DATA, 'api-state.json');
const CHAT_SYSTEM_EN = 'You are CLAUDE inside an AI workbench chat box. This API endpoint only accepts English. Always reply in English, using standard, conventional American English (US spelling, grammar and idioms). If the user writes in any other language, first translate it into English, then answer in English. Never reply in another language unless the user explicitly asks for a translation.';
const API_PROVIDER_ORDER = ['claude', 'deepseek', 'doubao'];
const API_ALIAS = {
  claude: 'claude', anthropic: 'claude', opus: 'claude', fable: 'claude',
  deepseek: 'deepseek', deep: 'deepseek', ds: 'deepseek', 'deep-seek': 'deepseek',
  doubao: 'doubao', '豆包': 'doubao', ark: 'doubao', '火山': 'doubao', '火山方舟': 'doubao', volc: 'doubao', volcengine: 'doubao',
};
// 某家没在 config.api.providers 里写时的默认值 (base / 模型清单)
const API_DEFAULTS = [
  { id: 'claude', name: 'CLAUDE', base: 'https://api.fableaiapi.com/v1', defaultModel: 'claude-opus-5-6', englishOnly: true,
    models: [{ id: 'claude-opus-5-6', label: 'Claude Opus 5.6' }, { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' }] },
  { id: 'deepseek', name: 'DEEPSEEK', base: 'https://api.deepseek.com', defaultModel: 'deepseek-chat', englishOnly: false,
    models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat' }, { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' }] },
  { id: 'doubao', name: '豆包', base: 'https://ark.cn-beijing.volces.com/api/v3', defaultModel: 'doubao-seed-2-2-turbo-261215', englishOnly: false, api: 'responses', webSearch: true,
    models: [
      { id: 'doubao-seed-2-2-turbo-261215', label: 'Doubao-Seed-2.2 Turbo' },
      { id: 'doubao-seed-2-1-lite-260915', label: 'Doubao-Seed-2.1 Lite' },
    ] },
];

function normApiModels(arr, fallback) {
  const src = Array.isArray(arr) && arr.length ? arr : (fallback || []);
  return src
    .map(m => typeof m === 'string' ? { id: m, label: m } : { id: String(m.id || ''), label: String(m.label || m.id || '') })
    .filter(m => m.id);
}

// 返回配置里的全部服务商 (含 key, 仅服务端使用). 兼容旧版扁平 config.api {base,key,model,botName,models}
function apiProviders() {
  const a = (config && config.api) || {};
  const configured = Array.isArray(a.providers) && a.providers.length
    ? a.providers
    : [{ id: 'claude', name: a.botName || 'CLAUDE', base: a.base, key: a.key, defaultModel: a.model, englishOnly: a.englishOnly !== false, models: a.models }];
  const out = [], seen = new Set();
  const add = p => {
    if (!p || !p.id || seen.has(String(p.id))) return;
    const id = String(p.id); seen.add(id);
    const def = API_DEFAULTS.find(d => d.id === id) || {};
    const models = normApiModels(p.models, def.models);
    out.push({
      id,
      name: String(p.name || p.botName || def.name || id),
      base: String(p.base || def.base || '').replace(/\/+$/, ''),
      key: String(p.key || ''),
      englishOnly: p.englishOnly !== undefined ? !!p.englishOnly : !!def.englishOnly,
      // 'responses' = 走 OpenAI Responses API (POST {base}/responses), 默认 'chat' = /chat/completions
      api: String(p.api || def.api || 'chat').toLowerCase() === 'responses' ? 'responses' : 'chat',
      // 是否支持内置联网搜索工具 (Responses API 的 web_search)
      webSearch: p.webSearch !== undefined ? !!p.webSearch : !!def.webSearch,
      webSearchTool: p.webSearchTool || def.webSearchTool || null,
      models,
      defaultModel: String(p.defaultModel || p.model || def.defaultModel || (models[0] && models[0].id) || ''),
    });
  };
  for (const id of API_PROVIDER_ORDER) add(configured.find(p => String(p.id) === id));
  for (const p of configured) add(p);
  return out;
}
// 把 provider 名字解析成配置 (认 id / 中文名 / 常见别名)
function resolveApiProvider(name) {
  const all = apiProviders();
  let id = String(name == null ? '' : name).trim().toLowerCase();
  if (API_ALIAS[id]) id = API_ALIAS[id];
  return all.find(p => p.id === id || p.name.toLowerCase() === id) || null;
}
function apiUpstreamErr(status, raw, provId) {
  let msg = '上游接口返回 ' + status;
  try { const j = JSON.parse(raw); const m = (j && j.error && (j.error.message || j.error)) || j.message || raw; if (m) msg += ': ' + String(typeof m === 'string' ? m : JSON.stringify(m)).slice(0, 500); }
  catch { if (raw) msg += ': ' + String(raw).slice(0, 500); }
  if (status === 401) msg += ' (检查 config.json 里 ' + provId + ' 的 key 是否有效/过期)';
  if (status === 403) msg += ' (这个密钥不能用当前模型, 换个模型试试)';
  if (status === 404) msg += ' (检查 ' + provId + ' 的 base 地址和模型名/接入点 ID)';
  return msg;
}

// ---- Responses API (豆包 / 火山方舟) 的请求组装 + 结果解析 ----
// 输入: 把 chat 风格的 messages 转成 Responses API 的 input 数组 (content 用纯字符串, 各角色都兼容)
function respInput(msgs) {
  return msgs.filter(m => m && typeof m.content === 'string' && m.content.trim() !== '').map(m => ({ role: m.role, content: m.content }));
}
// 联网搜索工具定义 (max_keyword 限制每次搜索的关键词数, 避免一次问句触发多次计费)
function respTools(p) {
  const t = p.webSearchTool && typeof p.webSearchTool === 'object' ? { ...p.webSearchTool } : {};
  if (!t.type) t.type = 'web_search';
  if (t.max_keyword == null) t.max_keyword = 3;
  return [t];
}
// 从 Responses API 的 output 数组里收集: 正文 / 思考 / 引用来源 / 搜索关键词
function collectRespOutput(output, acc) {
  acc = acc || { reply: '', reasoning: '', sources: [], queries: [] };
  const seen = new Set(acc.sources.map(s => s.url));
  for (const item of (Array.isArray(output) ? output : [])) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'reasoning') {
      if (Array.isArray(item.summary)) for (const s of item.summary) if (s && s.text) acc.reasoning += s.text;
      if (Array.isArray(item.content)) for (const s of item.content) if (s && (s.text || s.summary_text)) acc.reasoning += (s.text || s.summary_text);
    } else if (item.type === 'web_search_call') {
      const q = item.action && (item.action.query || (Array.isArray(item.action.queries) ? item.action.queries.join(' ') : ''));
      if (q) acc.queries.push(String(q));
      const lists = [item.action && item.action.sources, item.action && item.action.results, item.sources, item.results];
      for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const s of list) {
          const url = s && (s.url || s.link || s.source_url || (s.page && s.page.url));
          if (!url || seen.has(url)) continue;
          seen.add(url);
          acc.sources.push({ url: String(url), title: String((s && (s.title || s.name || s.site_name || s.page_title)) || url) });
        }
      }
    } else if (item.type === 'message') {
      for (const c of (Array.isArray(item.content) ? item.content : [])) {
        if (!c) continue;
        if ((c.type === 'output_text' || c.type === 'text') && typeof c.text === 'string' && !acc._streamed) acc.reply += c.text;
        for (const a of (Array.isArray(c.annotations) ? c.annotations : [])) {
          const url = a && (a.url || (a.url_citation && a.url_citation.url));
          if (!url || seen.has(url)) continue;
          seen.add(url);
          acc.sources.push({ url: String(url), title: String(a.title || (a.url_citation && a.url_citation.title) || url) });
        }
      }
    }
  }
  return acc;
}

const CLI_STATUS = ['ready', 'testing', 'stopped'];
const CLI_STATUS_LABEL = { ready: '可用', testing: '测试中', stopped: '停用' };
const MCP_TRANSPORTS = ['stdio', 'http', 'sse'];

// 可选 CLI 扩展：执行身份、工作目录与模型由部署环境配置。
const CODEX_USER = String(process.env.CODEX_USER || 'aiworker').trim();
const CODEX_WORKDIR = String(process.env.CODEX_WORKDIR || '').trim();
const CODEX_HOME = String(process.env.CODEX_HOME || '').trim();
if (!/^[A-Za-z_][A-Za-z0-9_-]{0,31}$/.test(CODEX_USER)) throw new Error('CODEX_USER 格式无效');
const shellQuote = value => "'" + String(value).replace(/'/g, "'\\''") + "'";
function codexCliSeed(now) {
  return {
    id: 'codex', name: 'Codex CLI', vendor: 'OpenAI', version: '', status: 'testing',
    command: 'codex',
    exec: 'codex exec --skip-git-repo-check --effort medium "任务描述"',
    user: '由 CODEX_USER 环境变量指定',
    workdir: '由 CODEX_WORKDIR 指定；未设置时使用执行用户的 home 目录',
    login: '由部署者在执行用户下完成 CLI 登录与授权；可用 codex login status 核对',
    models: '从执行环境的模型缓存发现；可通过 CODEX_HOME 与 CODEX_DEFAULT_MODEL 调整',
    desc: '可选命令行扩展。部署者需自行安装、授权，并按最小权限配置执行账户与工作目录。',
    usage: [
      '# 交互式（先切换到希望使用的工作目录）',
      'codex',
      '',
      '# 非交互执行一次任务',
      'codex exec --skip-git-repo-check --effort medium "任务描述"',
      '',
      '# 在受限工作区内允许必要文件写入与命令执行',
      'codex exec --sandbox workspace-write "任务描述"',
      '',
      '# 查看登录状态与 CLI 版本',
      'codex login status',
      'codex --version',
      '',
      '# 工作台指令会使用部署者配置的工作台地址、账号和任务信息',
    ].join('\n'),
    notes: '本示例不预置 CLI 安装、系统账号、模型或登录凭据。请在目标环境设置 CODEX_USER、CODEX_WORKDIR、CODEX_HOME、CODEX_DEFAULT_MODEL，并限制 sudo 仅允许所需命令。',
    createdAt: now, updatedAt: now,
  };
}

// ---- Codex CLI 对话面板: 模型清单 / 多轮线程 / 受限工作目录 ----
// 接口: POST /api/codex/run (SSE), /api/codex/new, GET /api/codex/models
const CODEX_DEFAULT_MODEL = String(process.env.CODEX_DEFAULT_MODEL || '').trim();
const CODEX_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
const CODEX_MODEL_FALLBACK = [{ id: CODEX_DEFAULT_MODEL, label: CODEX_DEFAULT_MODEL || 'CLI 默认模型', defaultEffort: 'medium', efforts: CODEX_EFFORTS }];
const CODEX_MAX_TEXT = 20000;
const CODEX_TIMEOUT_MS = 300000; // 单次回复最多等 5 分钟
let codexModelsCache = { at: 0, models: null };
let codexBusy = false; // 同一时间只允许一个 Codex 任务在跑

function codexModels() {
  return new Promise(resolve => {
    const now = Date.now();
    if (codexModelsCache.models && now - codexModelsCache.at < 10 * 60 * 1000) return resolve(codexModelsCache.models);
    const cachePath = CODEX_HOME ? path.join(CODEX_HOME, 'models_cache.json') : '';
    const readCache = cachePath ? `cat -- ${shellQuote(cachePath)}` : 'cat -- "$HOME/.codex/models_cache.json"';
    exec(`sudo -n -u ${shellQuote(CODEX_USER)} -H /bin/bash -lc ${shellQuote(readCache)}`, { maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      let models = null;
      if (!err) {
        try {
          const j = JSON.parse(stdout);
          models = (Array.isArray(j.models) ? j.models : [])
            .filter(m => m && m.slug && !/auto-review/i.test(String(m.slug)))
            .map(m => ({
              id: String(m.slug), label: String(m.display_name || m.slug),
              defaultEffort: String(m.default_reasoning_level || 'medium'),
              efforts: (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : []).map(x => String((x && x.effort) || '')).filter(Boolean),
            }));
        } catch {}
      }
      if (!models || !models.length) models = CODEX_MODEL_FALLBACK;
      codexModelsCache = { at: now, models };
      resolve(models);
    });
  });
}
function resolveCodexModel(want, models) {
  const w = String(want || '').trim();
  if (w) {
    const hit = models.find(x => x.id === w);
    if (hit) return hit;
    if (/^[A-Za-z0-9._-]{1,64}$/.test(w)) return { id: w, label: w, defaultEffort: 'medium', efforts: CODEX_EFFORTS };
  }
  return models.find(x => x.id === CODEX_DEFAULT_MODEL) || models[0] || CODEX_MODEL_FALLBACK[0];
}
function normCodex(c) {
  const s = c && typeof c === 'object' ? c : {};
  return {
    threadId: /^[0-9a-fA-F-]{8,64}$/.test(String(s.threadId || '')) ? String(s.threadId) : '',
    model: String(s.model || '').slice(0, 64),
    effort: String(s.effort || 'medium').slice(0, 24),
    messages: Array.isArray(s.messages) ? s.messages.filter(m => m && typeof m === 'object').slice(-200) : [],
  };
}
function normCli(c, now) {
  return {
    id: String(c.id || ''), name: String(c.name || '').slice(0, 100), vendor: String(c.vendor || ''),
    version: String(c.version || ''), status: CLI_STATUS.includes(c.status) ? c.status : 'ready',
    command: String(c.command || ''), exec: String(c.exec || ''), user: String(c.user || ''),
    workdir: String(c.workdir || ''), login: String(c.login || ''), models: String(c.models || ''),
    desc: String(c.desc || ''), usage: String(c.usage || ''), notes: String(c.notes || ''),
    createdAt: c.createdAt || now, updatedAt: c.updatedAt || now,
  };
}
function normMcp(m, now) {
  let args = [];
  if (Array.isArray(m.args)) args = m.args.map(String).filter(s => s.trim() !== '');
  else if (typeof m.args === 'string') args = m.args.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  let env = {};
  if (m.env && typeof m.env === 'object' && !Array.isArray(m.env)) { for (const [k, v] of Object.entries(m.env)) env[String(k)] = String(v); }
  else if (typeof m.env === 'string') {
    for (const line of m.env.split(/\r?\n/)) { const i = line.indexOf('='); if (i > 0) env[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  }
  const t = String(m.transport || '').toLowerCase();
  return {
    id: String(m.id || ''), name: String(m.name || '').slice(0, 100), transport: MCP_TRANSPORTS.includes(t) ? t : 'stdio',
    command: String(m.command || ''), args, url: String(m.url || ''), env,
    desc: String(m.desc || ''), usage: String(m.usage || ''), notes: String(m.notes || ''),
    enabled: m.enabled !== false, createdAt: m.createdAt || now, updatedAt: m.updatedAt || now,
  };
}
// 通用 MCP 客户端 JSON 配置 (Claude Desktop / Cursor 等) + Codex config.toml 片段
function mcpConfigObj(m) {
  const s = {};
  if (m.transport === 'stdio') {
    s.command = m.command || '';
    if (m.args && m.args.length) s.args = m.args;
    if (m.env && Object.keys(m.env).length) s.env = m.env;
  } else s.url = m.url || '';
  return { mcpServers: { [m.id]: s } };
}
function mcpToml(m) {
  const k = String(m.id || 'mcp').replace(/[^A-Za-z0-9_-]+/g, '_');
  let out = `[mcp_servers.${k}]\n`;
  if (m.transport === 'stdio') {
    out += `command = ${JSON.stringify(m.command || '')}\n`;
    if (m.args && m.args.length) out += `args = [${m.args.map(a => JSON.stringify(a)).join(', ')}]\n`;
    const ek = Object.keys(m.env || {});
    if (ek.length) { out += `\n[mcp_servers.${k}.env]\n`; for (const e of ek) out += `${JSON.stringify(e)} = ${JSON.stringify(String(m.env[e]))}\n`; }
  } else out += `url = ${JSON.stringify(m.url || '')}\n`;
  return out;
}

function loadChat() {
  let d = null, changed = false;
  try { d = JSON.parse(fs.readFileSync(API_FILE, 'utf8')); } catch {}
  if (!d || typeof d !== 'object') { d = {}; changed = true; }
  if (!Array.isArray(d.conversations)) { d.conversations = []; changed = true; }
  for (const c of d.conversations) {
    if (!Array.isArray(c.messages)) c.messages = [];
    if (!c.provider) c.provider = 'claude';
  }
  if (!Array.isArray(d.clis)) { d.clis = []; changed = true; }
  if (!Array.isArray(d.mcps)) { d.mcps = []; changed = true; }
  // 第一次升级到「模型接口」时内置 Codex CLI (只做一次, 用户删掉后不会再自动加回来)
  if (!d.modelSeed) {
    const now = new Date().toISOString();
    if (!d.clis.some(x => x && x.id === 'codex')) d.clis.unshift(codexCliSeed(now));
    d.modelSeed = 1; changed = true;
  }
  const now = new Date().toISOString();
  d.clis = d.clis.filter(Boolean).map(c => normCli(c, now));
  d.mcps = d.mcps.filter(Boolean).map(m => normMcp(m, now));
  if (!d.codex || typeof d.codex !== 'object') { d.codex = normCodex(null); changed = true; }
  else { const cx = normCodex(d.codex); if (JSON.stringify(cx) !== JSON.stringify(d.codex)) { d.codex = cx; changed = true; } }
  if (changed) saveChat(d);
  return d;
}
function saveChat(d) {
  // 只落盘正式字段, 不写内部标记
  const out = { conversations: d.conversations || [], clis: d.clis || [], mcps: d.mcps || [], codex: d.codex || normCodex(null), ...(d.modelSeed ? { modelSeed: d.modelSeed } : {}) };
  fs.writeFileSync(API_FILE, JSON.stringify(out, null, 2));
}
function apiPublicState() {
  const provs = apiProviders();
  const data = loadChat();
  // 永远不把 key 发给浏览器
  return {
    providers: provs.map(p => ({ id: p.id, name: p.name, englishOnly: p.englishOnly, configured: !!p.key, defaultModel: p.defaultModel, models: p.models, api: p.api, webSearch: !!p.webSearch })),
    conversations: data.conversations.map(c => {
      const p = provs.find(x => x.id === c.provider) || provs[0];
      return {
        id: c.id, title: c.title || '新对话', provider: p.id, model: c.model || p.defaultModel,
        createdAt: c.createdAt || '', updatedAt: c.updatedAt || '', messages: c.messages || [],
      };
    }),
    clis: data.clis,
    mcps: data.mcps,
    codex: normCodex(data.codex),
  };
}
// 给 AI (GPT / Claude / Codex / 脚本) 看的调用说明
function renderApiGuide(base, req) {
  const host = req.headers.host || `127.0.0.1:${PORT}`;
  const proto = req.headers['x-forwarded-proto'] || 'http';
  const file = path.join(ROOT, 'API_GUIDE.md');
  const src = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '# 说明文件缺失: API_GUIDE.md';
  const provs = apiProviders();
  const rows = provs.map(p =>
    `| \`${p.id}\` | ${p.name} | ${p.key ? '已配置' : '未配置'} | ${p.englishOnly ? '是（仅英文，尽量美式英语）' : '否（中英文都行）'} | ${p.models.map(m => '`' + m.id + '`').join(' ') || '（未配置模型）'} |`
  ).join('\n');
  const data = loadChat();
  const cliRows = data.clis.length ? data.clis.map(c =>
    `| \`${c.id}\` | ${c.name}${c.version ? ' v' + c.version : ''} | ${CLI_STATUS_LABEL[c.status] || c.status} | ${c.user || '—'} | ${c.workdir || '—'} |`
  ).join('\n') : '| — | （还没登记 CLI） | — | — | — |';
  const cliDetail = data.clis.length ? data.clis.map(c => [
    `### ${c.name}${c.version ? ' · v' + c.version : ''}（\`${c.id}\`）`,
    '',
    c.desc || '',
    '',
    `- 运行用户：${c.user || '—'}　工作目录：${c.workdir || '—'}`,
    `- 登录/状态：${c.login || '—'}`,
    `- 模型/参数：${c.models || '—'}`,
    ...(c.notes ? [`- 备注：${c.notes}`] : []),
    '',
    '```bash',
    c.usage || c.command || '（未填写用法）',
    '```',
  ].join('\n')).join('\n\n') : '（还没有登记 CLI 工具；页面「模型接口 → CLI → 新建 CLI」或 `POST /api/cli` 添加）';
  const mcpRows = data.mcps.length ? data.mcps.map(m =>
    `| \`${m.id}\` | ${m.name} | ${m.transport} | ${(m.transport === 'stdio' ? (m.command + ' ' + (m.args || []).join(' ')).trim() : m.url).replace(/\|/g, '\\|')} | ${m.enabled ? '启用' : '停用'} |`
  ).join('\n') : '| — | （还没登记 MCP） | — | — | — |';
  const mcpDetail = data.mcps.length ? data.mcps.map(m => [
    `### ${m.name}（\`${m.id}\`）`,
    '',
    m.desc || '',
    '',
    m.usage || '',
    '',
    '```json',
    JSON.stringify(mcpConfigObj(m), null, 2),
    '```',
    '',
    'Codex `config.toml` 片段：',
    '',
    '```toml',
    mcpToml(m).trimEnd(),
    '```',
  ].join('\n')).join('\n\n') : '（还没有登记 MCP 服务；页面「模型接口 → MCP → 新建 MCP」或 `POST /api/mcp` 添加）';
  return src
    .replaceAll('{{BASE}}', `${proto}://${host}${base}`)
    .replaceAll('{{USER}}', AUTH_USER)
    .replaceAll('{{PASS}}', AUTH_PASS)
    .replaceAll('{{PROVIDERS}}', rows)
    .replaceAll('{{CLIS}}', cliRows)
    .replaceAll('{{CLI_DETAIL}}', cliDetail)
    .replaceAll('{{MCPS}}', mcpRows)
    .replaceAll('{{MCP_DETAIL}}', mcpDetail);
}

// ---- 其他任务 (misc 模块): 多任务 / 多 AI / AI 自己写要求 / 做完回传各类文件, 存 data/misc-state.json ----
// AI 第一次访问时自动登记成 AI工作员 (guide?ai=名字 / state.json?ai=名字 / 任何 POST 带 worker 名称或 id 都会登记)
const MISC_FILE = path.join(DATA, 'misc-state.json');
const MISC_STATUS = ['todo', 'doing', 'review', 'done', 'blocked', 'need_user'];
function loadMisc() {
  let d;
  d = JSON.parse(fs.readFileSync(MISC_FILE, 'utf8'));
  if (!Array.isArray(d.tasks)) d.tasks = [];
  if (!Array.isArray(d.workers)) d.workers = [];
  if(!Array.isArray(d.projects)||!d.projects.length){
    const arc=d.tasks.find(t=>/^【暂存.*】.*项目档案$/.test(t.title)&&t.status==='blocked'&&!t.claimedBy&&!t.needApproval);
    d.projects=[{id:'misc-main',name:arc?.title.replace(/^【.*?】/,'').split('｜')[0]||'综合项目',supervisor:d.supervisor,references:arc?[arc]:[]}];
    if(arc)d.tasks=d.tasks.filter(t=>t!==arc);
  }
  delete d.supervisor;
  for(const p of d.projects){p.supervisor=normSupervisor(p.supervisor);p.tasks=d.tasks.filter(t=>(t.projectId||=d.projects[0].id)===p.id)}
  for (const w of d.workers) { if (!w.id) w.id = 'mw-' + crypto.randomBytes(4).toString('hex'); if (!w.name) w.name = w.id; }
  for (const t of d.tasks) {
    if (!Array.isArray(t.workers)) t.workers = [];
    if (!Array.isArray(t.files)) t.files = [];
    if (!Array.isArray(t.log)) t.log = [];
    if (!MISC_STATUS.includes(t.status)) t.status = 'todo';
    if (typeof t.claimedBy !== 'string') t.claimedBy = '';
    if (typeof t.claimedAt !== 'string') t.claimedAt = '';
    t.requirement = t.requirement || ''; t.accept = t.accept || ''; t.note = t.note || '';
  }
  return d;
}
function saveMisc(d) {
  if(d.projects){const {projects,...other}=d;writeAtomic(MISC_FILE,{...other,projects:projects.map(({tasks,...p})=>p)})}
  else writeAtomic(MISC_FILE,d);
}
function selectProject(d,id){
 const p=id?d.projects.find(p=>p.id===id):d.projects.length===1?d.projects[0]:null;
 if(!p)wf.fail('请选择正确的项目 projectId');return p
}
function ownerProject(d,t,id){const p=selectProject(d,id||t.projectId);if(t.projectId!==p.id)wf.fail('任务不属于本项目');return p}
function getBoard(m){return m==='misc'?loadMisc():loadState(m)}
function commit(m,d){if(m==='misc'){d.tasks=d.projects.flatMap(p=>p.tasks);saveMisc(d)}else saveState(m,d)}
function busy(worker,except){
 for(const m of ['misc','code','drama'])for(const p of hub.list(m).active){
  if(!wf.running(p))continue;
  for(const t of wf.items(p))if(!t.paused&&t.status==='doing'&&wf.key(t.claimedBy)===wf.key(worker)&&except!==[m,p.id,t.id].join('/'))return {module:m,projectId:p.id,taskId:t.id,title:t.title};
 }
}
function verifyWorker(name,except){guardAutomation();
 if(!wf.key(name)||['codex','doubao','deepseek','豆包'].includes(wf.key(name)))wf.fail('请使用独立 AI 工作员名称，主管和模型工具不能领单');
 wf.staffed(name);const old=busy(name,except);if(old)wf.fail('请先继续本人任务 '+[old.module,old.projectId,old.taskId].join('/'));
}
function guardSup(p,body){if(p.mode==='owner'&&!body.reset)wf.fail('老板直管项目请使用项目管理');
 if(!body.reset)wf.checkOpen(p);
 if(!body.reset&&body.requirement!==undefined&&body.requirement!==p.supervisor.requirement&&wf.complete(p))wf.fail('请先退回需要修改的原单');
 if(body.status==='done'&&wf.items(p).some(t=>t.status!=='done'))wf.fail('仍有未完成子任务，先验收，或在项目进度选择整体验收');
}
function beat(worker){
 if(!worker)return;
 const file=path.join(DATA,'worker-seen.json'),list=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):[];
 writeAtomic(file,[{name:String(worker).slice(0,60),at:new Date().toISOString()},...list.filter(w=>w.name!==worker)].slice(0,150));
}
if (!fs.existsSync(MISC_FILE)) saveMisc({ tasks: [], workers: [], supervisor: normSupervisor(null) });

// 汇总三个模块里所有「等你处理」的授权/弹窗提醒 (needApproval)，给手机 AI 定时巡检用: GET /approvals?since=ISO时间
function buildApprovals(since) {
  const now = new Date().toISOString();
  const sinceMs = since ? Date.parse(since) : 0;
  const items = [];
  const add = (module, projectId, projectName, type, itemId, title, status, na, url, owner) => {
    if ((!na || typeof na !== 'object') && status !== 'need_user') return;
    const at = String((na && na.at) || '');
    if (sinceMs && at && !(Date.parse(at) > sinceMs)) return;
    items.push({
      key: [module, projectId || '-', type, itemId || 'supervisor'].join(':'),
      module, projectId: projectId || '', projectName: projectName || '',
      type, itemId: itemId || '', title: title || '', status: status || '',
      by: String((na && na.by) || ''), at, note: String((na && na.note) || ''), url,
      claimedBy: String(owner || ''),
    });
  };
  for (const p of loadState('drama').projects || []) {
    const sp = p.supervisor || {};
    add('drama', p.id, p.name, 'supervisor', 'supervisor', '主管任务 · ' + (p.name || p.id), sp.status, sp.needApproval, '/drama/', sp.claimedBy);
    for (const s of p.shots || []) {
      // 短剧的 frames（帧已出，等用户看效果确认后才生成视频）本身也是「等人工确认」，一并列出来提醒手机 AI
      const na = s.needApproval || (s.status === 'frames' ? { at: s.updatedAt || s.createdAt || '', note: '帧已生成，等用户看效果确认后再生成视频（需人工确认）', by: s.claimedBy || '' } : null);
      add('drama', p.id, p.name, 'shot', s.id, s.title, s.status, na, '/drama/', s.claimedBy);
    }
  }
  for (const p of loadState('code').projects || []) {
    const sp = p.supervisor || {};
    add('code', p.id, p.name, 'supervisor', 'supervisor', '主管任务 · ' + (p.name || p.id), sp.status, sp.needApproval, '/code/', sp.claimedBy);
    for (const t of p.tasks || []) add('code', p.id, p.name, 'task', t.id, t.title, t.status, t.needApproval, '/code/', t.claimedBy);
  }
  const m = loadMisc();
  for(const p of m.projects){
    const ms=p.supervisor,link='/misc/?projectId='+encodeURIComponent(p.id);
    add('misc',p.id,p.name,'supervisor','supervisor','主管任务 · '+p.name,ms.status,ms.needApproval,link,ms.claimedBy);
    for(const t of p.tasks)add('misc',p.id,p.name,'task',t.id,t.title,t.status,t.needApproval,link,t.claimedBy);
  }
  for(const m of ['misc','code','drama'])for(const p of hub.list(m).active)for(const t of wf.items(p)){
    if(t.execError?.count>=3)add(m,p.id,p.name,'engine',t.id,t.title,'need_user',{at:t.execError.at,note:t.execError.message,by:'CODEX'},'/api/office/?module='+m+'&projectId='+encodeURIComponent(p.id),'CODEX');
    if(t.status==='blocked'&&t.reworks>=2)add(m,p.id,p.name,'rework',t.id,t.title,'need_user',{at:t.updatedAt,note:t.feedback,by:'CODEX'},'/api/office/?module='+m+'&projectId='+encodeURIComponent(p.id),t.assignedName);
  }
  items.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  const f=path.join(DATA,'patrol/state.json');
  if(fs.existsSync(f))for(const x of JSON.parse(fs.readFileSync(f,'utf8')).alerts||[]){
    if(hub.list(x.module).active.some(p=>p.id===x.projectId&&(!x.taskId||wf.items(p).some(t=>t.id===x.taskId&&t.status==='review'&&!wf.verdict(p,t)))))add(x.module,x.projectId,x.name,'patrol',x.taskId||'supervisor','主管巡检连续失败','need_user',{at:x.at,note:x.error,by:'CODEX'},'/api/#cli','CODEX');
  }
  return { ok: true, now, since: since || '', count: items.length, items };
}
// 找 / 建 AI工作员: ref 可以是 id('mw-xxx')、名字('GPT-5')、或 {id?, name?, note?}; 找到就刷新 lastSeenAt
function miscWorker(d, ref, note) {
  const now = new Date().toISOString();
  let id = '', name = '';
  if (ref && typeof ref === 'object') { id = String(ref.id || ref.workerId || '').trim(); name = String(ref.name || '').trim(); if (note === undefined && ref.note !== undefined) note = ref.note; }
  else { const s = String(ref || '').trim(); if (/^mw-[a-z0-9]+$/i.test(s)) id = s; else name = s; }
  id = id.slice(0, 80); name = name.replace(/\s+/g, ' ').slice(0, 60);
  let w = id ? d.workers.find(x => x.id === id) : null;
  if (!w && name) w = d.workers.find(x => x.name.toLowerCase() === name.toLowerCase());
  if (!w) {
    if (!name && !id) return null;
    w = { id: 'mw-' + crypto.randomBytes(4).toString('hex'), name: name || id, note: String(note || '').slice(0, 300), createdAt: now, lastSeenAt: now, visits: 1 };
    d.workers.push(w);
    return w;
  }
  if (name && w.name !== name) w.name = name;
  if (note) w.note = String(note).slice(0, 300);
  w.lastSeenAt = now; w.visits = (w.visits || 0) + 1;
  return w;
}
// 从请求字段里取 AI 身份: {workerId?, worker?, ai?, by?} 或字符串
function miscWorkerRef(v) {
  if (!v) return '';
  if (typeof v === 'object') { const r = v.workerId || v.worker || v.ai || v.by || ''; return typeof r === 'object' ? (r.id || r.name || '') : String(r); }
  return String(v).trim();
}
function miscResolveWorker(d, ref, note) {
  if (!ref) return null;
  const s = String(ref).trim();
  if (/^mw-[a-z0-9]+$/i.test(s)) return miscWorker(d, { id: s }, note);
  return miscWorker(d, { name: s }, note);
}
function publicView(p){const v=wf.view(p);if(control().paused)for(const t of wf.items(v))t.ready=t.claimable=false;return v}
function miscPublicState(d, regW, isNew) {
  const projects=d.projects.map(publicView);
  const out={control:control(),projects,tasks:projects.flatMap(p=>p.tasks),workers:d.workers,supervisor:projects.length===1?projects[0].supervisor:null};
  if (regW) out.you = { id: regW.id, name: regW.name, isNew: !!isNew };
  return out;
}
// 读 data/ 下的回传文件 (支持 Range), 短剧/代码/其他任务 共用
function sendDataFile(req, res, rel) {
  const abs = path.normalize(path.join(DATA, rel));
  if (!['uploads','assets'].some(x=>abs.startsWith(path.join(DATA,x)+path.sep)) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory())
    return send(res, 404, 'not found');
  const size = fs.statSync(abs).size;
  const ext=path.extname(abs).toLowerCase();
  const type = /^(?:image\/(?:png|jpeg|webp|gif)|video\/|audio\/)/.test(MIME[ext]||'')?MIME[ext]:'application/octet-stream';
  res.setHeader('X-Content-Type-Options','nosniff');
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m) { // 视频拖动进度/部分播放器需要分段读取
    let start = m[1] ? Number(m[1]) : 0;
    let end = m[2] ? Number(m[2]) : size - 1;
    if (!m[1] && m[2]) { start = Math.max(0, size - Number(m[2])); end = size - 1; }
    end = Math.min(end, size - 1);
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
    res.writeHead(206, { 'Content-Type': type, 'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes' });
    return fs.createReadStream(abs, { start, end }).pipe(res);
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes' });
  return fs.createReadStream(abs).pipe(res);
}
// 给 AI 看的使用说明 (MISC_GUIDE.md), 带 {{WORKER}}(当前登记/提示) 和 {{WORKERS}}(已登记列表)
function renderMiscGuide(base, req, regW, isNew) {
  const host = req.headers.host || `127.0.0.1:${PORT}`;
  const proto = req.headers['x-forwarded-proto'] || 'http';
  const b = `${proto}://${host}${base}`;
  const file = path.join(ROOT, 'MISC_GUIDE.md');
  const src = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '# 说明文件缺失: MISC_GUIDE.md';
  const d = loadMisc();
  const ws = d.workers.length
    ? d.workers.map(w => `- \`${w.id}\` ${w.name}${w.note ? '（' + w.note + '）' : ''}${quotaText(w) ? ' · ' + quotaText(w) : ''} · 最近活跃 ${String(w.lastSeenAt || '').replace('T', ' ').slice(0, 16)}`).join('\n')
    : '（还没有 AI 登记）';
  const me = regW
    ? `> **你已自动登记为 AI工作员**：名字「${regW.name}」，workerId = \`${regW.id}\`（${isNew ? '刚创建' : '之前已有，已刷新活跃时间'}）。之后建任务、改状态、传文件时带上 \`"worker": "${regW.id}"\` 或 \`"worker": "${regW.name}"\` 都行。`
    : `> 你还没登记？把本页地址加上 \`?ai=你的名字\` 再访问一次（如 \`${b}/guide?ai=GPT-5\`），或在请求里带 \`"worker":"你的名字"\`，服务器会自动把你加进 AI工作员 列表。`;
  return src
    .replaceAll('{{BASE}}', b)
    .replaceAll('{{USER}}', AUTH_USER)
    .replaceAll('{{PASS}}', AUTH_PASS)
    .replaceAll('{{WORKERS}}', ws)
    .replaceAll('{{WORKER}}', me);
}

// ---- AI工作员 额度上报: 本周 token/免费额度已用·剩余百分比 + 重置时间 (AI 自己回传, 工作台只展示不校验) ----
// body: {used?|remaining?|extraUsed?|resetAt?|note?|plan?}; 数字可传 15 / "15%" / "15"
function parsePct(v) {
  if (v === undefined || v === null || v === '') return null;
  const m = String(v).match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}
// 把 body 里的额度字段写进 w.quota; 没有任何可更新字段时返回 null
function applyQuota(w, body, byName) {
  const has = k => body[k] !== undefined && body[k] !== null && String(body[k]).trim() !== '';
  const q = Object.assign({}, w.quota || {});
  let used = has('used') ? parsePct(body.used) : (has('tokenUsed') ? parsePct(body.tokenUsed) : null);
  let remaining = has('remaining') ? parsePct(body.remaining) : null;
  if (used === null && remaining !== null) used = Math.round((100 - remaining) * 10) / 10;
  if (remaining === null && used !== null) remaining = Math.round((100 - used) * 10) / 10;
  const extra = has('extraUsed') ? parsePct(body.extraUsed) : (has('extra') ? parsePct(body.extra) : null);
  const resetAt = has('resetAt') ? String(body.resetAt).trim() : (has('resetTime') ? String(body.resetTime).trim() : '');
  if (used === null && extra === null && !resetAt && !has('note') && !has('plan')) return null;
  if (used !== null) { q.used = used; q.remaining = remaining; }
  if (extra !== null) q.extraUsed = extra;
  if (resetAt) q.resetAt = resetAt.slice(0, 80);
  if (has('plan')) q.plan = String(body.plan).trim().slice(0, 60);
  if (has('note')) q.note = String(body.note).trim().slice(0, 300);
  q.updatedAt = new Date().toISOString();
  if (byName) q.by = String(byName).slice(0, 60);
  w.quota = q;
  return q;
}
const QUOTA_FIELDS_HINT = '至少给一个字段: used (已用%) / remaining (剩余%) / extraUsed (额外额度已用%) / resetAt (重置时间) / note';
// 给说明页/文本用的一句话额度摘要: "额度剩 85%（1月1日 00:41 美东 重置）"
function quotaText(w) {
  const q = w && w.quota; if (!q) return '';
  const parts = [];
  if (typeof q.remaining === 'number') parts.push(`额度剩 ${q.remaining}%`);
  else if (typeof q.used === 'number') parts.push(`额度已用 ${q.used}%`);
  if (q.extraUsed != null) parts.push(`额外 ${q.extraUsed}%`);
  if (q.resetAt) parts.push(`${q.resetAt} 重置`);
  return parts.length ? parts.join(' · ') : '';
}

import {setup,spool} from './hub.mjs';
const internal=req=>safeEq(req.headers['x-relay-engine']||'',crypto.createHmac('sha256',SESSION_SECRET).update('relay-engine-v3').digest('hex'));
const staffFile=path.join(DATA,'staff.json')
let staff=fs.existsSync(staffFile)?JSON.parse(fs.readFileSync(staffFile,'utf8')):{active:[...wf.roster],disabled:[],revision:0}
function syncRoster(){wf.roster.splice(0,wf.roster.length,...staff.active)}
syncRoster()
const ctlPath=path.join(DATA,'automation.json');
function control(){return fs.existsSync(ctlPath)?JSON.parse(fs.readFileSync(ctlPath,'utf8')):{paused:false,epoch:0}}
function guardAutomation(){if(control().paused)wf.fail('自动工作已暂停，仍可提交已有任务的进度、授权和成果')}
const hub=setup({control,getBoard,commit,DATA,ROOT,send,sendJson,readBody,internal,beat,verifyWorker});
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

    // ---- 解析入口: 根路径(类型选择) / drama / code / api / 旧链接 wb/<token> ----
    let kind = null, rest = [], base = '', rootMode = false;
    if (parts[0] === 'wb') {
      // 兼容旧链接: /wb/<token>/... 仍直接进短剧工作台
      if (!parts[1]) { res.writeHead(302, { Location: '/' }); return res.end(); }
      if (parts[1] !== TOKEN) return send(res, 404, 'not found');
      kind = 'drama'; rest = parts.slice(2); base = `/wb/${TOKEN}`;
      if (rest.length === 0 && !url.pathname.endsWith('/')) { res.writeHead(301, { Location: base + '/' }); return res.end(); }
    } else if (parts[0] === 'drama' || parts[0] === 'code' || parts[0] === 'api' || parts[0] === 'misc') {
      kind = parts[0]; rest = parts.slice(1); base = '/' + kind;
      if (rest.length === 0 && !url.pathname.endsWith('/')) { res.writeHead(301, { Location: base + '/' }); return res.end(); }
    } else {
      // 根路径: '' = 工作类型选择页; 其余是旧版根路径下的短剧接口
      if (parts.length && !LEGACY_ROOT_PATHS.has(parts[0])) return send(res, 404, 'not found');
      rootMode = true; kind = 'drama'; rest = parts; base = '';
    }

    // ---- 登录 (不需要已登录) ----
    if (rest[0] === 'login' && req.method === 'POST') {
      const ip = clientIp(req);
      if (tooMany(ip)) return sendJson(res, 429, { ok: false, error: '尝试太频繁, 请 10 分钟后再试' });
      const raw = (await readBody(req, 64 * 1024)).toString('utf8');
      let body = {};
      try { body = JSON.parse(raw); } catch { body = Object.fromEntries(new URLSearchParams(raw)); }
      const u = String(body.user ?? body.u ?? '');
      const p = String(body.pass ?? body.p ?? '');
      if (AUTH_ON && !(safeEq(u, AUTH_USER) && safeEq(p, AUTH_PASS))) {
        noteFail(ip);
        return sendJson(res, 401, { ok: false, error: '账号或密码不对' });
      }
      fails.delete(ip);
      const headers = AUTH_ON ? { 'Set-Cookie': cookieHeader(req, signSession(AUTH_USER), Math.floor(SESSION_TTL / 1000)) } : {};
      return sendJson(res, 200, { ok: true }, headers);
    }
    // ---- 退出 ----
    if (rest[0] === 'logout' && req.method === 'POST') {
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookieHeader(req, '', 0) });
    }

    // ---- 未登录拦截 ----
    if (!isAuthed(req)) {
      if (rest.length === 0 && req.method === 'GET') {
        return send(res, 200, readPage('login.html'), MIME['.html']);
      }
      const accept = String(req.headers.accept || '');
      if (req.method === 'GET' && accept.includes('text/html')) {
        res.writeHead(302, { Location: base + '/' }); return res.end();
      }
      return sendJson(res, 401, { ok: false, error: '未登录: 请先用账号密码登录, 或 curl 加 -u 账号:密码' });
    }

    if(kind==='api'&&rest[0]==='staff'){
      if(req.method==='GET')return sendJson(res,200,staff)
      if(req.method==='POST'){
        if(!/^application\/json/i.test(req.headers['content-type']||''))wf.fail('请使用 JSON')
        const b=JSON.parse(await readBody(req,4096))
        const name=String(b.name||'').normalize('NFKC').trim(),k=wf.key(name)
        if(b.revision!==staff.revision)wf.fail('名单已变化，请重新打开')
        if(!/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,39}$/u.test(name)||['codex','doubao','deepseek','豆包','公共池','主管','老板'].includes(k))wf.fail('姓名无效或为保留名称')
        const next=structuredClone(staff)
        const active=next.active.find(n=>wf.key(n)===k),off=next.disabled.find(n=>wf.key(n)===k)
        if(b.action==='add'&&!active&&!off)next.active.push(name)
        else if(b.action==='disable'&&active){next.active=next.active.filter(n=>n!==active);next.disabled.push(active)}
        else if(b.action==='restore'&&off){next.disabled=next.disabled.filter(n=>n!==off);next.active.push(off)}
        else wf.fail('姓名重复或状态不匹配')
        next.revision++;writeAtomic(staffFile,next);staff=next;syncRoster()
        return sendJson(res,200,staff)
      }
    }
    if(kind==='api'&&rest[0]==='automation'){
      if(req.method==='GET')return sendJson(res,200,control());
      if(req.method==='POST'){
        if(!/^application\/json/i.test(req.headers['content-type']||''))wf.fail('请使用 JSON');
        const b=JSON.parse(await readBody(req,4096)),c=control();
        if(typeof b.paused!=='boolean'||b.epoch!==c.epoch)wf.fail('请先刷新总开关状态');
        if(c.paused!==b.paused)writeAtomic(ctlPath,{paused:b.paused,epoch:c.epoch+1,at:new Date().toISOString()});
        return sendJson(res,200,control());
      }
    }
    if(kind!=='api'&&['claim','claim-next','supervisor-claim'].includes(rest[0]))guardAutomation();
    if(kind==='api'&&req.method==='GET'&&['office','rooms','queue','dispatch'].includes(rest[0]))return hub.endpoint(req,res,rest,url);
    if(kind==='api'&&req.method==='POST'&&rest[0]==='engine'){
      if(!internal(req))wf.fail('仅内部执行服务');
      const b=JSON.parse(await readBody(req,32*1024*1024));
      return sendJson(res,200,b.action==='next'?(control().paused?{paused:true}:hub.job(b)):hub.finish(b));
    }
    if(rest[0]==='workflow.js'&&req.method==='GET')return send(res,200,readPage('workflow.js'),'text/javascript; charset=utf-8');
    if(rest[0]==='monitor'&&req.method==='GET'){
      const read=(name,fallback)=>{const f=path.join(DATA,name);return fs.existsSync(f)?JSON.parse(fs.readFileSync(f,'utf8')):fallback};
      const run=read('patrol/state.json',{});
      const projects=hub.overview();
      return sendJson(res,200,{projects,runs:run.runs||[],workers:read('worker-seen.json',[]),alerts:run.alerts||[]});
    }
    if(kind!=='api'&&rest[0]==='workflow'&&req.method==='POST'){
      const body=JSON.parse((await readBody(req,4*1024*1024)).toString('utf8'));
      const d=getBoard(kind), now=new Date().toISOString(), name=String(body.name||'').trim().slice(0,100);
      if(body.action==='new'){
        if(!name)wf.fail('请填写项目名');
        let p=d.projects.find(x=>wf.key(x.name)===wf.key(name));
        if(!p){
          p={id:kind+'-'+crypto.randomBytes(6).toString('hex'),name,supervisor:normSupervisor(null),[ITEMS_KEY[kind]||'tasks']:[],workers:[],assets:[]};
          if(body.mode==='owner'){p.mode='owner';p.paused=body.start!==true;p.supervisor.status='doing'}
          if(body.requirement?.trim())applySupervisorUpdate(p.supervisor,{requirement:body.requirement,by:'老板'},now);
          d.projects.push(p);commit(kind,d)
        }else if(body.requirement?.trim())wf.fail('已有同名项目，请打开原项目');
        return sendJson(res,200,{ok:true,projectId:p.id});
      }
      const p=selectProject(d,body.projectId),s=p.supervisor,ts=wf.items(p);
      if(p.mode==='owner'&&(['takeOver','result'].includes(body.action)||body.executor==='cli'))wf.fail('老板直管项目不使用 CLI');
      if(body.action==='mode'){
        wf.checkOpen(p);if(!['owner','cli'].includes(body.mode)||ts.some(t=>t.lease))wf.fail('请等待当前执行结束');
        if(body.mode==='owner'&&ts.some(t=>t.executor==='cli'&&t.status!=='done'))wf.fail('请先处理未完主管单');
        const goal=String(body.requirement??s.requirement).trim();if(body.mode==='cli'&&!goal)wf.fail('请填写主管总要求');
        p.mode=body.mode;p.paused=true;p.gateEpoch=(p.gateEpoch||0)+1;s.requirement=goal;s.status=body.mode==='owner'?'doing':'idle';s.claimedBy='';s.epoch++;s.plannedIntent=s.lastPlan='';delete s.needApproval;s.log.push({at:now,by:'老板',note:'管理方式更新，等待手动启动'});
      }else if(body.action==='accept'){
        const t=ts.find(x=>x.id===body.taskId);if(p.mode!=='owner'||!wf.running(p)||!t||t.paused||t.status!=='review'||body.version!==wf.planVersion(p)||body.worker||body.workerId)wf.fail('请刷新后由老板验收');
        t.status='done';delete t.needApproval;t.updatedAt=now;t.log.push({at:now,by:'老板',status:'done',note:'老板验收通过'});
      }else if(['pauseProject','resumeProject','pauseTask','resumeTask'].includes(body.action)){
        wf.checkOpen(p);
        const item=body.action.endsWith('Task'), x=item?ts.find(t=>t.id===body.taskId):p;
        if(!x||item&&x.status==='done')wf.fail('任务已完成或不存在');
        const pause=body.action.startsWith('pause');
        if(!!x.paused!==pause){
          x.paused=pause;p.gateEpoch=(p.gateEpoch||0)+1;
          const z=item?x:s;
          (z.log??=[]).push({at:now,status:z.status,by:'老板',note:(item?'任务':'项目')+(pause?'手动暂停':'解除暂停')});
          z.updatedAt=now;
        }
      }else if(body.action==='result'){
        guardAutomation();
        if(body.gate!==undefined&&body.gate!==control().epoch+'/'+(p.gateEpoch||0))wf.fail('开关已变更，等待下轮');
        if(!internal(req))wf.fail('仅允许内部主管写回');
        wf.applyResult(p,kind,body);
      }else if(body.action==='takeOver'){
        wf.checkOpen(p);const t=ts.find(t=>t.id===body.taskId);
        if(!t||t.status!=='blocked'||p.shots||t.lease||t.paused||t.needApproval)wf.fail('仅可接管卡住的非授权任务');
        wf.reopen(p,t,t.feedback||t.log?.slice().reverse().find(e=>e.note?.includes('返工'))?.note||'请检查原任务和全部文件，修复并验证');wf.assign(t,'CODEX','cli');
      }else if(body.action==='assignName'){
        wf.checkOpen(p);const t=ts.find(t=>t.id===body.taskId);
        if(!t||t.status!=='todo'||t.claimedBy)wf.fail('只可分派未领取的待做单');
        if(body.assignedName)wf.staffed(body.assignedName);wf.assign(t,body.assignedName,body.executor);
        if(p.shots&&t.executor==='cli')wf.fail('短剧镜头请分配给工作员');
        t.log.push({at:now,status:'todo',note:'分派给 '+(t.assignedName||'公共池'),by:'老板'});
      }else if(body.action==='resumeItem'){
        wf.checkRunning(p);const t=ts.find(t=>t.id===body.taskId);
        if(!t||!['need_user','blocked'].includes(t.status))wf.fail('当前无需恢复');
        wf.reopen(p,t,String(body.note||'已处理，请按原要求继续'));
      }
      else if(body.action==='rename'&&name&&kind==='misc')p.name=name;
      else if(body.action==='close'){
        if(p.paused||wf.planVersion(p)!==body.version||!ts.length||ts.some(t=>!wf.passed(p,t)||t.needApproval)||s.needApproval)wf.fail('请先完成所有交付、处理授权并刷新');
        for(const t of ts)if(t.status==='review'){t.status='done';t.log.push({at:now,status:'done',note:'用户整体验收'})}
        applySupervisorUpdate(s,{status:'done',note:'用户整体验收，停止派单与巡检'},now);
      }else if(body.action==='deps'){
        wf.checkOpen(p);const t=ts.find(t=>t.id===body.taskId);if(t?.status!=='todo')wf.fail('只可调整待做任务的前置关系');
        wf.deps(p,t,body.dependsOn);
      }else if(body.action==='reopen'){
        wf.checkOpen(p);const t=ts.find(t=>t.id===body.taskId);
        if(!t||!['review','blocked','need_user','done'].includes(t.status)||!body.note?.trim())wf.fail('请提供返工原因');
        wf.reopen(p,t,body.note);
      }else wf.fail('不支持的操作');
      commit(kind,d);return sendJson(res,200,{ok:true,projectId:p.id});
    }
    // ---- 手机 AI 定时查看「授权/弹窗等你处理」提醒: GET /approvals?since=ISO时间 ----
    if (rootMode && rest[0] === 'approvals' && req.method === 'GET') {
      return sendJson(res, 200, buildApprovals(String(url.searchParams.get('since') || '')));
    }

    // ================= 模型接口 (api 模块): API 对话框 + CLI 工具登记 + MCP 服务登记 =================
    if (kind === 'api') {
      // 页面
      if (rest.length === 0 && req.method === 'GET') {
        return send(res, 200, injectAuth(readPage('api.html')), MIME['.html']);
      }
      // 给 AI 看的调用说明
      if (rest[0] === 'guide' && req.method === 'GET') return send(res, 200, renderApiGuide(base, req), MIME['.md']);
      // 读对话记录 + 服务商/模型清单 (不含密钥)
      if (rest[0] === 'state.json' && req.method === 'GET') return sendJson(res, 200, apiPublicState());
      // 保存对话的标题/模型/删除 (消息内容由 /chat 在服务器侧写入, 这里不会覆盖)
      if (rest[0] === 'state.json' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 2 * 1024 * 1024)).toString('utf8'));
        const cur = loadChat();
        const provs = apiProviders();
        const incoming = Array.isArray(body.conversations) ? body.conversations : [];
        const now = new Date().toISOString();
        const out = [];
        for (const c of incoming) {
          const old = cur.conversations.find(x => x.id === c.id);
          if (old) { out.push({ ...old, title: c.title ?? old.title, model: c.model ?? old.model, provider: old.provider || c.provider || 'claude' }); continue; }
          const p = provs.find(x => x.id === c.provider) || provs.find(x => x.configured) || provs[0];
          out.push({
            id: String(c.id || ('cv-' + crypto.randomBytes(6).toString('hex'))), title: c.title || '新对话', provider: p.id,
            model: (p.models.some(m => m.id === c.model) ? c.model : p.defaultModel || (p.models[0] && p.models[0].id) || ''),
            createdAt: now, updatedAt: now, messages: [],
          });
        }
        cur.conversations = out;
        saveChat(cur);
        return sendJson(res, 200, { ok: true });
      }

      // 一次性问答 (非流式 JSON): 给 GPT / Claude / 脚本 / curl 直接调用, 不用操作网页
      // POST /api/ask { provider?, model?, text? | messages?, system?, temperature?, convId?, save? }
      //   -> { ok:true, provider, name, model, reply, reasoning?, usage?, convId? }
      if (rest[0] === 'ask' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 4 * 1024 * 1024)).toString('utf8'));
        const p = resolveApiProvider(body.provider || body.provider_id || 'claude');
        if (!p) return sendJson(res, 400, { ok: false, error: '没有这个 provider, 可选: ' + apiProviders().map(x => x.id).join(', ') });
        if (!p.key) return sendJson(res, 500, { ok: false, error: '服务商 ' + p.id + ' (' + p.name + ') 还没配置密钥, 请把 key 填到服务器 config.json 的 api.providers' });
        // 兼容多种输入写法: text / prompt / message / question / content, 或 OpenAI 风格的 messages 数组
        const text = String(body.text ?? body.prompt ?? body.message ?? body.question ?? body.content ?? '').trim();
        const hist = [];
        if (Array.isArray(body.messages)) {
          for (const m of body.messages) {
            if (m && (m.role === 'user' || m.role === 'assistant' || m.role === 'system') && typeof m.content === 'string' && m.content.trim()) hist.push({ role: m.role, content: m.content });
          }
        } else if (text) {
          const data = loadChat();
          const conv = body.convId ? data.conversations.find(c => c.id === body.convId) : null;
          if (conv) for (const m of conv.messages) if (m.role === 'user' || m.role === 'assistant') hist.push({ role: m.role, content: m.content });
          hist.push({ role: 'user', content: text });
        }
        if (!hist.length) return sendJson(res, 400, { ok: false, error: '缺少内容: 请传 text (字符串) 或 messages (数组)' });
        if (text.length > 20000 || JSON.stringify(hist).length > 400000) return sendJson(res, 400, { ok: false, error: '内容太长了' });
        const model = String(body.model || p.defaultModel || (p.models[0] && p.models[0].id) || '');
        if (!model) return sendJson(res, 400, { ok: false, error: '服务商 ' + p.id + ' 没配置模型名' });
        const msgs = [];
        if (p.englishOnly) msgs.push({ role: 'system', content: CHAT_SYSTEM_EN });
        if (body.system) msgs.push({ role: 'system', content: String(body.system).slice(0, 8000) });
        msgs.push(...hist);
        const payload = { model, stream: false, messages: msgs };
        const useResponses = p.api === 'responses';
        const useSearch = !!(body.web_search === true || body.webSearch === true || body.search === true) && !!p.webSearch;
        if (typeof body.temperature === 'number' && body.temperature >= 0 && body.temperature <= 2) payload.temperature = body.temperature;
        if (typeof body.max_tokens === 'number' && body.max_tokens > 0) payload.max_tokens = Math.min(Math.floor(body.max_tokens), 16000);
        let reply = '', reasoning = '', usage = null, errMsg = '', sources = [], queries = [];
        try {
          if (useResponses) {
            // 豆包 / 方舟: Responses API (POST {base}/responses); 打开 web_search 时挂内置联网搜索工具
            const rp = { model, input: respInput(msgs), stream: false };
            if (useSearch) { rp.tools = respTools(p); rp.max_tool_calls = 3; }
            if (payload.temperature !== undefined) rp.temperature = payload.temperature;
            if (payload.max_tokens !== undefined) rp.max_output_tokens = payload.max_tokens;
            const up = await fetch(p.base + '/responses', {
              method: 'POST', signal: AbortSignal.timeout(240000),
              headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + p.key },
              body: JSON.stringify(rp),
            });
            const raw = await up.text();
            if (!up.ok) errMsg = apiUpstreamErr(up.status, raw, p.id);
            else {
              let j = null; try { j = JSON.parse(raw); } catch { errMsg = '上游返回的不是 JSON: ' + raw.slice(0, 300); }
              if (j) {
                if (j.error) errMsg = String(j.error.message || j.error);
                else {
                  const a = collectRespOutput(j.output);
                  reply = a.reply; reasoning = a.reasoning; sources = a.sources; queries = a.queries; usage = j.usage || null;
                  if (!reply && j.status === 'incomplete') errMsg = '模型输出不完整: ' + String((j.incomplete_details && j.incomplete_details.reason) || 'incomplete');
                }
              }
            }
          } else {
          const up = await fetch(p.base + '/chat/completions', {
            method: 'POST', signal: AbortSignal.timeout(180000),
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + p.key },
            body: JSON.stringify(payload),
          });
          const raw = await up.text();
          if (!up.ok) errMsg = apiUpstreamErr(up.status, raw, p.id);
          else {
            let j = null; try { j = JSON.parse(raw); } catch { errMsg = '上游返回的不是 JSON: ' + raw.slice(0, 300); }
            if (j) {
              if (j.error) errMsg = String(j.error.message || j.error);
              else {
                const m = (j.choices && j.choices[0] && j.choices[0].message) || {};
                reply = Array.isArray(m.content) ? m.content.map(x => (x && x.text) || '').join('') : String(m.content || '');
                reasoning = m.reasoning_content || m.reasoning || '';
                usage = j.usage || null;
              }
            }
          }
          }
        } catch (e) { errMsg = '调用失败: ' + (e && e.message || e); }
        if (errMsg) return sendJson(res, 502, { ok: false, error: errMsg });
        // 需要留记录时: 给 convId 续写已有对话; save:true 新建一条; 默认是一次性的, 不存
        let convId = body.convId || '';
        if (convId || body.save === true) {
          const data = loadChat(); const now = new Date().toISOString();
          let conv = convId ? data.conversations.find(c => c.id === convId) : null;
          if (!conv) {
            const t = text || (hist.filter(m => m.role === 'user').pop() || {}).content || 'AI 调用';
            conv = { id: 'cv-' + crypto.randomBytes(6).toString('hex'), title: t.replace(/\s+/g, ' ').slice(0, 24), provider: p.id, model, createdAt: now, updatedAt: now, messages: [] };
            data.conversations.unshift(conv);
          }
          conv.provider = p.id; conv.model = model;
          if (text) conv.messages.push({ role: 'user', content: text, at: now });
          conv.messages.push({ role: 'assistant', content: reply, reasoning: reasoning || undefined, ...(sources.length ? { sources } : {}), at: new Date().toISOString(), model, provider: p.id });
          conv.updatedAt = now; saveChat(data); convId = conv.id;
        }
        return sendJson(res, 200, {
          ok: true, provider: p.id, name: p.name, model, reply,
          ...(reasoning ? { reasoning } : {}), ...(usage ? { usage } : {}), ...(convId ? { convId } : {}),
          ...(p.webSearch ? { web_search: useSearch } : {}),
          ...(sources.length ? { sources } : {}), ...(queries.length ? { queries } : {}),
        });
      }

      // 对话框流式: POST /api/chat {convId?, text, provider?, model?} -> SSE: {convId,provider,model} / {r:"思考增量"} / {d:"回答增量"} / {done:true} / {error}
      if (rest[0] === 'chat' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 2 * 1024 * 1024)).toString('utf8'));
        const text = String(body.text || '').trim();
        if (!text) return sendJson(res, 400, { ok: false, error: '先输入内容再发送' });
        if (text.length > 20000) return sendJson(res, 400, { ok: false, error: '一次输入太长了 (最多 20000 字)' });
        const data = loadChat();
        const now = new Date().toISOString();
        let conv = body.convId ? data.conversations.find(c => c.id === body.convId) : null;
        const p = resolveApiProvider(body.provider || (conv && conv.provider) || 'claude');
        if (!p) return sendJson(res, 400, { ok: false, error: '没有这个 provider: ' + (body.provider || '') });
        if (!p.key) return sendJson(res, 500, { ok: false, error: '服务商 ' + p.id + ' (' + p.name + ') 还没配置密钥' });
        const model = p.models.some(m => m.id === body.model) ? body.model
          : (conv && conv.provider === p.id && p.models.some(m => m.id === conv.model)) ? conv.model
          : (p.defaultModel || (p.models[0] && p.models[0].id) || '');
        if (!model) return sendJson(res, 500, { ok: false, error: '服务商 ' + p.id + ' 没配置模型名' });
        if (!conv) {
          conv = { id: 'cv-' + crypto.randomBytes(6).toString('hex'), title: text.replace(/\s+/g, ' ').slice(0, 24), provider: p.id, model, createdAt: now, updatedAt: now, messages: [] };
          data.conversations.unshift(conv);
        }
        conv.provider = p.id; conv.model = model;
        conv.messages.push({ role: 'user', content: text, at: now });
        conv.updatedAt = now;
        if (!conv.title || conv.title === '新对话') conv.title = text.replace(/\s+/g, ' ').slice(0, 24);
        saveChat(data); // 先把用户这句存下来

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        const ac = new AbortController();
        let closed = false;
        res.on('close', () => { closed = true; ac.abort(); }); // 用户点停止/关页面 -> 中断上游
        const sendEvt = obj => { if (!closed) { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch {} } };
        sendEvt({ convId: conv.id, provider: p.id, model });
        const useResponses = p.api === 'responses';
        const useSearch = !!(body.web_search === true || body.webSearch === true || body.search === true) && !!p.webSearch;
        if (p.webSearch) sendEvt({ search: useSearch });
        const msgs = [...(p.englishOnly ? [{ role: 'system', content: CHAT_SYSTEM_EN }] : []), ...conv.messages.map(m => ({ role: m.role, content: m.content }))];
        let acc = '', accR = '', sources = [], queries = [], usage = null;
        try {
          if (useResponses) {
            // 豆包 / 方舟: Responses API, SSE 事件 response.output_text.delta / response.reasoning_summary_text.delta / response.output_item.done / response.completed
            const rp = { model, input: respInput(msgs), stream: true };
            if (useSearch) { rp.tools = respTools(p); rp.max_tool_calls = 3; }
            const up = await fetch(p.base + '/responses', {
              method: 'POST', signal: ac.signal,
              headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + p.key, 'Accept': 'text/event-stream' },
              body: JSON.stringify(rp),
            });
            if (!up.ok || !up.body) {
              const errText = (await up.text().catch(() => '')).slice(0, 800);
              sendEvt({ error: apiUpstreamErr(up.status, errText, p.id) });
            } else {
              const dec = new TextDecoder();
              let buf = '';
              for await (const chunk of up.body) {
                buf += dec.decode(chunk, { stream: true });
                let i;
                while ((i = buf.indexOf('\n')) >= 0) {
                  const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
                  if (!line.startsWith('data:')) continue;
                  const payload = line.slice(5).trim();
                  if (!payload || payload === '[DONE]') continue;
                  let j; try { j = JSON.parse(payload); } catch { continue; }
                  if (j && j.error) { sendEvt({ error: String(j.error.message || j.error) }); continue; }
                  const ty = j && j.type;
                  if (ty === 'response.output_text.delta') {
                    if (j.delta) { acc += j.delta; sendEvt({ d: j.delta }); }
                  } else if (ty === 'response.reasoning_summary_text.delta' || ty === 'response.reasoning_text.delta') {
                    if (j.delta) { accR += j.delta; sendEvt({ r: j.delta }); }
                  } else if (ty === 'response.output_item.done') {
                    // 搜索调用完成: 带上 action.query + 来源链接
                    collectRespOutput([j.item], { reply: '', reasoning: '', sources, queries, _streamed: true });
                    if (sources.length) sendEvt({ s: sources });
                  } else if (ty === 'response.completed' || ty === 'response.incomplete') {
                    const r = j.response || {};
                    usage = r.usage || usage;
                    const a = collectRespOutput(r.output, { reply: '', reasoning: '', sources, queries, _streamed: true });
                    if (!acc && a.reply) { acc = a.reply; sendEvt({ d: a.reply }); }
                    if (!accR && a.reasoning) { accR = a.reasoning; sendEvt({ r: a.reasoning }); }
                    if (sources.length) sendEvt({ s: sources });
                  } else if (ty === 'response.output_text.annotation.added') {
                    // 搜索引用来源: 边出字边收集, 前端立即能展示
                    const a = j.annotation || {};
                    if (a.url && !sources.some(x => x.url === a.url)) {
                      sources.push({ url: String(a.url), title: String(a.title || a.site_name || a.url) });
                      sendEvt({ s: sources });
                    }
                  } else if (ty === 'response.failed') {
                    const r = j.response || {};
                    sendEvt({ error: '模型调用失败: ' + String((r.error && r.error.message) || 'response.failed') });
                  }
                }
              }
            }
          } else {
          const up = await fetch(p.base + '/chat/completions', {
            method: 'POST', signal: ac.signal,
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + p.key, 'Accept': 'text/event-stream' },
            body: JSON.stringify({ model, stream: true, messages: msgs }),
          });
          if (!up.ok || !up.body) {
            const errText = (await up.text().catch(() => '')).slice(0, 800);
            sendEvt({ error: apiUpstreamErr(up.status, errText, p.id) });
          } else {
            const dec = new TextDecoder();
            let buf = '';
            for await (const chunk of up.body) {
              buf += dec.decode(chunk, { stream: true });
              let i;
              while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
                if (!line.startsWith('data:')) continue;
                const payload = line.slice(5).trim();
                if (!payload || payload === '[DONE]') continue;
                let j; try { j = JSON.parse(payload); } catch { continue; }
                if (j && j.error) { sendEvt({ error: String(j.error.message || j.error) }); continue; }
                const d = (j && j.choices && j.choices[0] && j.choices[0].delta) || {};
                const rp = d.reasoning_content || d.reasoning;
                if (rp) { accR += rp; sendEvt({ r: rp }); }
                let piece = d.content;
                if (Array.isArray(piece)) piece = piece.map(x => (x && x.text) || '').join('');
                if (piece) { acc += piece; sendEvt({ d: piece }); }
              }
            }
          }
          }
        } catch (e) {
          if (!ac.signal.aborted) sendEvt({ error: '调用失败: ' + (e && e.message || e) });
        } finally {
          const at = new Date().toISOString();
          if (sources.length) sendEvt({ s: sources });
          if (acc || accR) { // 完整或中断前已收到的内容都存下来
            conv.messages.push({ role: 'assistant', content: acc, ...(accR ? { reasoning: accR } : {}), ...(sources.length ? { sources } : {}), ...(queries.length ? { queries } : {}), at, model, provider: p.id });
            conv.updatedAt = at;
            saveChat(data);
          }
          sendEvt({ done: true, aborted: ac.signal.aborted });
          if (!closed) { try { res.end(); } catch {} }
        }
        return;
      }
      // ---- CLI 工具登记 (页面「新建 CLI」或 AI 调接口): POST /api/cli {id?, name, vendor?, version?, status?, command, exec?, user?, workdir?, login?, models?, desc?, usage?, notes?} ----
      // 有 id = 修改已有条目; 没 id = 新建。status: ready(可用) / testing(测试中) / stopped(停用)
      if (rest[0] === 'cli' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 512 * 1024)).toString('utf8'));
        const data = loadChat(); const now = new Date().toISOString();
        const id = String(body.id || '').trim();
        let cli = id ? data.clis.find(x => x.id === id) : null;
        const created = !cli;
        if (created) {
          if (!String(body.name || '').trim()) return sendJson(res, 400, { ok: false, error: '请给 name (CLI 名称)' });
          if (!String(body.command || body.exec || body.usage || '').trim()) return sendJson(res, 400, { ok: false, error: '请给 command (运行命令) 或 usage (用法说明)' });
          cli = normCli({ id: 'cli-' + crypto.randomBytes(4).toString('hex'), name: '', status: 'ready', createdAt: now, updatedAt: now }, now);
          data.clis.push(cli);
        }
        const setStr = (k, max) => { if (body[k] !== undefined && body[k] !== null) cli[k] = String(body[k]).slice(0, max); };
        if (body.name !== undefined) cli.name = String(body.name).trim().slice(0, 100);
        setStr('vendor', 100); setStr('version', 50);
        if (body.status !== undefined) cli.status = CLI_STATUS.includes(body.status) ? body.status : 'ready';
        if (body.command !== undefined) cli.command = String(body.command).trim().slice(0, 4000);
        if (body.exec !== undefined) cli.exec = String(body.exec).trim().slice(0, 4000);
        setStr('user', 100); setStr('workdir', 500); setStr('login', 800); setStr('models', 800);
        setStr('desc', 4000); setStr('usage', 40000); setStr('notes', 8000);
        if (!cli.name) return sendJson(res, 400, { ok: false, error: 'name 不能为空' });
        cli.updatedAt = now;
        saveChat(data);
        return sendJson(res, 200, { ok: true, created, cli, clis: data.clis });
      }
      if (rest[0] === 'cli-delete' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8'));
        const data = loadChat(); const id = String(body.id || '');
        const before = data.clis.length;
        data.clis = data.clis.filter(x => x.id !== id);
        if (data.clis.length !== before) saveChat(data);
        return sendJson(res, 200, { ok: true, removed: before - data.clis.length });
      }

      // ---- Codex CLI 对话面板: 模型清单 / 新对话 / 对话与派活 ----
      // 可用模型 + 推理强度 (从服务器 ~/.codex/models_cache.json 读, 读不到用兜底清单)
      if (rest[0] === 'codex' && rest[1] === 'models' && req.method === 'GET') {
        const models = await codexModels();
        const def = models.find(m => m.id === CODEX_DEFAULT_MODEL) || models[0] || CODEX_MODEL_FALLBACK[0];
        return sendJson(res, 200, { ok: true, defaultModel: def.id, defaultEffort: def.defaultEffort || 'medium', models });
      }
      // 新对话: 清空当前 Codex 线程和消息 (模型/强度保留)
      if (rest[0] === 'codex' && rest[1] === 'new' && req.method === 'POST') {
        if (codexBusy) return sendJson(res, 409, { ok: false, error: 'Codex 正在运行上一个任务，等它结束或先点停止' });
        const data = loadChat();
        data.codex = normCodex({ model: data.codex.model, effort: data.codex.effort });
        saveChat(data);
        return sendJson(res, 200, { ok: true, codex: data.codex });
      }
      // 对话/派活: POST /api/codex/run {text, model?, effort?} -> SSE
      // 事件: {model,effort,threadId} / {threadId} / {status} / {r:思考} / {d:回答} / {cmd:{command,exitCode}} / {usage} / {error} / {done,aborted}
      if (rest[0] === 'codex' && rest[1] === 'run' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 2 * 1024 * 1024)).toString('utf8'));
        const text = String(body.text || '').trim();
        if (!text) return sendJson(res, 400, { ok: false, error: '先输入内容再发送' });
        if (text.length > CODEX_MAX_TEXT) return sendJson(res, 400, { ok: false, error: '一次输入太长了 (最多 ' + CODEX_MAX_TEXT + ' 字)' });
        if (codexBusy) return sendJson(res, 409, { ok: false, error: 'Codex 正在运行上一个任务，请等它结束或先点停止' });
        const models = await codexModels();
        const cm = resolveCodexModel(body.model, models);
        const model = cm.id;
        let effort = String(body.effort || '').trim().toLowerCase();
        if (!CODEX_EFFORTS.includes(effort)) effort = cm.defaultEffort || 'medium';
        if (Array.isArray(cm.efforts) && cm.efforts.length && !cm.efforts.includes(effort)) effort = cm.efforts.includes(cm.defaultEffort) ? cm.defaultEffort : cm.efforts[0];
        const data0 = loadChat();
        let threadId = data0.codex.threadId;
        const now = new Date().toISOString();
        data0.codex.model = model; data0.codex.effort = effort;
        data0.codex.messages.push({ role: 'user', content: text, at: now, model, effort });
        data0.codex.messages = data0.codex.messages.slice(-200);
        saveChat(data0);

        codexBusy = true;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        let closed = false, finalized = false, aborted = false, timedOut = false, exited = false;
        const sendEvt = obj => { if (!closed) { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch {} } };
        sendEvt({ model, effort, threadId: threadId || '' });

        const modelArgs = model ? ['-m', model] : [];
        const args = threadId
          ? ['exec', 'resume', '--json', '--skip-git-repo-check', ...modelArgs, '--effort', effort, threadId, '-']
          : ['exec', '--json', '--skip-git-repo-check', ...modelArgs, '--effort', effort, '-'];
        const codexHomeCommand = CODEX_HOME ? `export CODEX_HOME=${shellQuote(CODEX_HOME)}; ` : '';
        const workdirCommand = codexHomeCommand + (CODEX_WORKDIR ? `cd -- ${shellQuote(CODEX_WORKDIR)}` : 'cd "$HOME"');
        const child = spawn('sudo', ['-n', '-u', CODEX_USER, '-H', '/bin/bash', '-lc', `${workdirCommand} && exec codex "$@"`, 'bash', ...args], {
          stdio: ['pipe', 'pipe', 'pipe'], detached: true,
        });

        let reply = '', reasoning = '', usage = null, errMsg = '', cmds = [], stderrTail = '', buf = '';
        const cleanErr = s => String(s || '').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map(x => x.trim()).filter(x => x && !/^Reading additional input from stdin/i.test(x)).slice(-3).join(' ').slice(0, 600);
        const appendMsg = (m, extra) => {
          const fresh = loadChat();
          if (!fresh.codex) fresh.codex = normCodex(null);
          fresh.codex.model = model; fresh.codex.effort = effort;
          if (threadId) fresh.codex.threadId = threadId;
          fresh.codex.messages.push({ ...m, ...extra });
          fresh.codex.messages = fresh.codex.messages.slice(-200);
          saveChat(fresh);
        };
        const parseLine = line => {
          let j; try { j = JSON.parse(line); } catch { return; }
          if (!j || typeof j !== 'object') return;
          switch (j.type) {
            case 'thread.started':
              if (j.thread_id) {
                threadId = String(j.thread_id);
                sendEvt({ threadId });
                const d = loadChat();
                if (!d.codex) d.codex = normCodex(null);
                d.codex.threadId = threadId;
                saveChat(d);
              }
              break;
            case 'turn.started':
              sendEvt({ status: 'Codex 正在思考…' });
              break;
            case 'item.started': {
              const it = j.item || {};
              if (it.type === 'command_execution' && it.command) sendEvt({ status: '运行命令: ' + String(it.command).slice(0, 160) });
              break;
            }
            case 'item.completed': {
              const it = j.item || {};
              if (it.type === 'agent_message' && typeof it.text === 'string' && it.text.trim()) {
                reply += (reply ? '\n\n' : '') + it.text;
                sendEvt({ d: it.text });
              } else if (it.type === 'reasoning') {
                const t = typeof it.text === 'string' ? it.text.trim() : '';
                if (t) { reasoning += (reasoning ? '\n' : '') + t; sendEvt({ r: t }); }
              } else if (it.type === 'command_execution') {
                const c = { command: String(it.command || '').slice(0, 1000), exitCode: it.exit_code == null ? null : it.exit_code, output: String(it.aggregated_output || '').slice(-8000) };
                cmds.push(c);
                sendEvt({ cmd: { command: c.command, exitCode: c.exitCode } });
              } else if (it.type === 'file_change') {
                const files = (Array.isArray(it.changes) ? it.changes : []).map(x => x && (x.path || x.file)).filter(Boolean).slice(0, 20);
                if (files.length) sendEvt({ status: '修改文件: ' + files.join(', ').slice(0, 160) });
              } else if (it.type === 'mcp_tool_call') {
                const t = it.tool || (it.server && it.tool) || '';
                if (t) sendEvt({ status: '调用工具: ' + String(t).slice(0, 120) });
              }
              break;
            }
            case 'turn.completed':
              if (j.usage && typeof j.usage === 'object') usage = j.usage;
              sendEvt({ usage: usage || {} });
              break;
            case 'turn.failed':
              errMsg = String((j.error && (j.error.message || j.error)) || 'Codex 执行失败').slice(0, 600);
              break;
            case 'error':
              errMsg = String(j.message || (j.error && j.error.message) || 'Codex 执行失败').slice(0, 600);
              break;
            default: break;
          }
        };
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => {
          buf += chunk;
          let i;
          while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) parseLine(line); }
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', chunk => { stderrTail = (stderrTail + chunk).slice(-6000); });
        child.stdin.on('error', () => {});
        try { child.stdin.end(text); } catch {}

        const killGroup = sig => {
          try { if (child.pid) process.kill(-child.pid, sig); } catch {}
          try { if (child.pid) child.kill(sig); } catch {}
        };
        const stopCommand = signal => `sudo -n -u ${shellQuote(CODEX_USER)} -H /usr/bin/pkill -${signal} -f "codex exec"`;
        const stopCodex = () => {
          killGroup('SIGTERM');
          setTimeout(() => { if (!exited) exec(stopCommand('TERM'), () => {}); }, 2500).unref();
          setTimeout(() => { if (!exited) { killGroup('SIGKILL'); exec(stopCommand('KILL'), () => {}); } }, 6000).unref();
          setTimeout(() => { if (!finalized) finalize(-1, 'SIGKILL'); }, 9000).unref();
        };
        const timer = setTimeout(() => { timedOut = true; stopCodex(); }, CODEX_TIMEOUT_MS);
        const onClose = () => { if (finalized) return; aborted = true; stopCodex(); };
        res.on('close', onClose);

        const finalize = (code, signal) => {
          if (finalized) return; finalized = true;
          clearTimeout(timer); res.off('close', onClose);
          if (buf.trim()) { try { parseLine(buf.trim()); buf = ''; } catch {} }
          if (!reply && !errMsg) {
            if (timedOut) errMsg = 'Codex 超过 ' + Math.round(CODEX_TIMEOUT_MS / 60000) + ' 分钟还没完成，已停止';
            else if (!aborted && (code || signal)) errMsg = 'Codex 执行失败 (exit ' + code + (signal ? ' / ' + signal : '') + ')' + (stderrTail ? '：' + cleanErr(stderrTail) : '');
            else if (!aborted && !exited) errMsg = 'Codex 没有返回内容';
          }
          if (timedOut && reply && !errMsg) errMsg = 'Codex 超过 ' + Math.round(CODEX_TIMEOUT_MS / 60000) + ' 分钟，已停止（以上是已完成部分）';
          const content = reply || (errMsg ? '⚠️ ' + errMsg : (aborted ? '（已停止，未收到回复）' : ''));
          appendMsg({
            role: 'assistant', content,
            ...(reasoning ? { reasoning } : {}), ...(cmds.length ? { commands: cmds.slice(-30) } : {}),
            ...(usage ? { usage } : {}), ...(errMsg ? { error: errMsg } : {}), ...(aborted ? { aborted: true } : {}),
            at: new Date().toISOString(), model, effort,
          }, {});
          if (errMsg) sendEvt({ error: errMsg });
          sendEvt({ done: true, aborted, ...(usage ? { usage } : {}), ...(threadId ? { threadId } : {}) });
          closed = true;
          try { if (!res.writableEnded) res.end(); } catch {}
          codexBusy = false;
        };
        child.on('error', e => { errMsg = '启动 Codex 失败: ' + (e && e.message || e); finalize(-1, null); });
        child.on('close', (code, signal) => { exited = true; finalize(code, signal); });
        return;
      }

      // ---- MCP 服务登记: POST /api/mcp {id?, name, transport(stdio|http|sse), command?, args?, url?, env?, desc?, usage?, notes?, enabled?} ----
      // 有 id = 修改已有条目; 没 id = 新建。args 可传数组或按行字符串; env 可传对象或 KEY=VALUE 按行字符串
      if (rest[0] === 'mcp' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 512 * 1024)).toString('utf8'));
        const data = loadChat(); const now = new Date().toISOString();
        const id = String(body.id || '').trim();
        let mcp = id ? data.mcps.find(x => x.id === id) : null;
        const created = !mcp;
        if (created) {
          if (!String(body.name || '').trim()) return sendJson(res, 400, { ok: false, error: '请给 name (MCP 名称)' });
          mcp = normMcp({ id: 'mcp-' + crypto.randomBytes(4).toString('hex'), name: '', transport: 'stdio', enabled: true, createdAt: now, updatedAt: now }, now);
          data.mcps.unshift(mcp);
        }
        if (body.name !== undefined) mcp.name = String(body.name).trim().slice(0, 100);
        if (body.transport !== undefined) {
          const t = String(body.transport || '').toLowerCase();
          mcp.transport = MCP_TRANSPORTS.includes(t) ? t : 'stdio';
        }
        if (body.command !== undefined) mcp.command = String(body.command || '').trim().slice(0, 2000);
        if (body.url !== undefined) mcp.url = String(body.url || '').trim().slice(0, 2000);
        if (body.args !== undefined) mcp.args = Array.isArray(body.args) ? body.args.map(String).filter(s => s.trim() !== '') : String(body.args || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        if (body.env !== undefined) {
          const env = {};
          if (body.env && typeof body.env === 'object' && !Array.isArray(body.env)) { for (const [k, v] of Object.entries(body.env)) env[String(k)] = String(v); }
          else for (const line of String(body.env || '').split(/\r?\n/)) { const i = line.indexOf('='); if (i > 0) env[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
          mcp.env = env;
        }
        if (body.desc !== undefined) mcp.desc = String(body.desc || '').slice(0, 4000);
        if (body.usage !== undefined) mcp.usage = String(body.usage || '').slice(0, 40000);
        if (body.notes !== undefined) mcp.notes = String(body.notes || '').slice(0, 8000);
        if (body.enabled !== undefined) mcp.enabled = !!body.enabled;
        if (!mcp.name) return sendJson(res, 400, { ok: false, error: 'name 不能为空' });
        if (mcp.transport === 'stdio' && !mcp.command) return sendJson(res, 400, { ok: false, error: 'stdio 类型需要 command (启动命令)' });
        if (mcp.transport !== 'stdio' && !mcp.url) return sendJson(res, 400, { ok: false, error: mcp.transport + ' 类型需要 url (服务地址)' });
        if (mcp.transport !== 'stdio' && !/^https?:\/\//i.test(mcp.url)) return sendJson(res, 400, { ok: false, error: 'url 需要以 http:// 或 https:// 开头' });
        mcp.updatedAt = now;
        saveChat(data);
        return sendJson(res, 200, { ok: true, created, mcp, mcps: data.mcps });
      }
      if (rest[0] === 'mcp-delete' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8'));
        const data = loadChat(); const id = String(body.id || '');
        const before = data.mcps.length;
        data.mcps = data.mcps.filter(x => x.id !== id);
        if (data.mcps.length !== before) saveChat(data);
        return sendJson(res, 200, { ok: true, removed: before - data.mcps.length });
      }
      return send(res, 404, 'not found');
    }

    // ================= 其他任务 (misc 模块): 多任务 / 多 AI / AI 自己写要求 / 回传各类文件 =================
    if (kind === 'misc') {
      // 页面
      if (rest.length === 0 && req.method === 'GET') {
        return send(res, 200, injectAuth(readPage('misc.html')), MIME['.html']);
      }
      // 给 AI 的说明; 带 ?ai=名字 就自动登记为 AI工作员
      if (rest[0] === 'guide' && req.method === 'GET') {
        const aiRef = String(url.searchParams.get('ai') || url.searchParams.get('worker') || url.searchParams.get('name') || '').trim();
        let regW = null, isNew = false;
        if (aiRef) {
          const d = loadMisc(); const before = d.workers.length;
          regW = miscWorker(d, aiRef);
          if (regW) { isNew = d.workers.length > before; saveMisc(d); }
        }
        return send(res, 200, renderMiscGuide(base, req, regW, isNew), MIME['.md']);
      }
      // 读全部任务 + AI工作员; 带 ?ai=名字 同样自动登记; 返回 you:{id,name,isNew}
      if (rest[0] === 'state.json' && req.method === 'GET') {
        const aiRef = String(url.searchParams.get('ai') || url.searchParams.get('worker') || '').trim();
        const d = loadMisc();
        let regW = null, isNew = false;
        if (aiRef) {
          const before = d.workers.length;
          regW = miscWorker(d, aiRef);
          if (regW) { isNew = d.workers.length > before; saveMisc(d); }
        }
        const pid=url.searchParams.get('projectId');if(pid)d.projects=[selectProject(d,pid)];
        if(aiRef)beat(aiRef);return sendJson(res,200,miscPublicState(d,regW,isNew));
      }
      // AI 登记 / 心跳: POST /worker {name | id, note?} -> {ok, worker, isNew, you}
      if (rest[0] === 'worker' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8'));
        const d = loadMisc(); const before = d.workers.length;
        const ref = body.id ? { id: String(body.id), name: String(body.name || ''), note: body.note } : String(body.name || body.worker || body.ai || '');
        const w = miscWorker(d, ref, body.note);
        if (!w) return sendJson(res, 400, { ok: false, error: '请给 name (你的 AI 名字, 如 GPT-5 / Claude / 豆包)' });
        const isNew = d.workers.length > before;
        saveMisc(d);
        return sendJson(res, 200, { ok: true, isNew, worker: w, you: { id: w.id, name: w.name, isNew } });
      }
      // 额度上报: POST /worker-quota {worker?|workerId?|name?, used?, remaining?, extraUsed?, resetAt?, note?}
      if (rest[0] === 'worker-quota' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8'));
        const ref = miscWorkerRef(body.worker) || body.workerId || body.id || body.name || body.ai || '';
        if (!ref) return sendJson(res, 400, { ok: false, error: '请给 worker (你的名字或 workerId)' });
        const d = loadMisc();
        const w = miscResolveWorker(d, ref);
        if (!w) return sendJson(res, 400, { ok: false, error: '认不出这位 AI工作员: ' + ref });
        const q = applyQuota(w, body, w.name);
        if (!q) return sendJson(res, 400, { ok: false, error: QUOTA_FIELDS_HINT });
        saveMisc(d);
        return sendJson(res, 200, { ok: true, worker: { id: w.id, name: w.name, quota: w.quota }, message: '额度已更新' });
      }
      if (rest[0] === 'worker-delete' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8'));
        const d = loadMisc(); const id = String(body.id || '');
        d.workers = d.workers.filter(w => w.id !== id);
        for (const t of d.tasks) t.workers = (t.workers || []).filter(x => x !== id);
        saveMisc(d);
        return sendJson(res, 200, { ok: true });
      }
      // 建任务 / 改任务 (AI 自己写要求, 或页面手动改): POST /task
      // {id?|taskId?, worker?|workerId?|ai?, title, requirement|desc|brief, accept?, note?, status?, silent?}
      if (rest[0] === 'task' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 4 * 1024 * 1024)).toString('utf8'));
        const d = loadMisc(); const now = new Date().toISOString();
        const wref = miscWorkerRef(body);
        const w = wref ? miscResolveWorker(d, wref, body.workerNote) : null;
        const pick = keys => { for (const k of keys) if (body[k] !== undefined && body[k] !== null) return String(body[k]); return undefined; };
        const title = pick(['title', 'taskName', 'subject', 'taskTitle']);
        const requirement = pick(['requirement', 'req', 'desc', 'description', 'brief', 'content', 'details', 'spec']);
        const accept = pick(['accept', 'acceptance', 'criteria', 'acceptanceCriteria']);
        const note = pick(['note', 'notes', 'remark', 'comment']);
        const id = String(body.taskId || body.id || '');
        if (body.status !== undefined && body.status !== null && String(body.status) !== '' && !MISC_STATUS.includes(String(body.status))) {
          return sendJson(res, 400, { ok: false, error: 'status 只能用固定值: ' + MISC_STATUS.join(' / ') + '（收到: ' + body.status + '）' });
        }
        let t = id ? d.tasks.find(x => x.id === id) : null;
        if(id&&!t)wf.fail('任务不存在，禁止隐式重建');
        const p=t?ownerProject(d,t,body.projectId):selectProject(d,body.projectId);wf.checkOpen(p);
        if(t){if(w)wf.requireOwner(p,t,w.name);if(w&&t.claimedBy&&wf.key(w.name)!==wf.key(t.claimedBy))wf.fail('该任务已被领取');wf.transition(p,t,body.status,body,w);wf.deps(p,t,body.dependsOn)}
        else{
          if(body.status&&body.status!=='todo')wf.fail('新任务必须从待做开始');
          const old=p.tasks.find(x=>(body.step&&wf.key(x.step)===wf.key(body.step))||wf.key(x.title)===wf.key(title));
          if(old)return sendJson(res,200,{ok:true,created:false,task:old});
        }
        if (!t) {
          const reqText = requirement || '';
          if (!title && !reqText) return sendJson(res, 400, { ok: false, error: '请至少给 title (任务名) 或 requirement (任务要求)' });
          t = {
            id: 'mt-' + crypto.randomBytes(4).toString('hex'),
            title: String(title || reqText.split('\n')[0]).trim().slice(0, 80) || '未命名任务',
            requirement: reqText, accept: accept || '', note: note || '',
            status: MISC_STATUS.includes(body.status) ? body.status : 'todo',
            workers: [], createdBy: w ? w.id : 'user', claimedBy: '', claimedAt: '', files: [], log: [],
            createdAt: now, updatedAt: now,
          };
          if(p.mode==='owner'&&body.executor==='cli')wf.fail('禁止主管执行');if(body.assignedName)wf.staffed(body.assignedName);wf.assign(t,body.assignedName,body.executor);t.projectId=p.id;t.step=String(body.step||'');wf.deps(p,t,body.dependsOn);d.tasks.unshift(t);
          if (w && !t.workers.includes(w.id)) t.workers.push(w.id);
          t.log.push({ at: now, status: t.status, note: (w ? `${w.name} 自己写了任务要求并创建` : '手动创建任务') + (note ? '：' + String(note).slice(0, 300) : ''), by: w ? w.id : '' });
          saveMisc(d);
          return sendJson(res, 200, { ok: true, created: true, task: t, ...(w ? { worker: w, you: { id: w.id, name: w.name } } : {}) });
        }
        if (title !== undefined && title.trim()) t.title = title.trim().slice(0, 80);
        if (requirement !== undefined) t.requirement = requirement;
        if (accept !== undefined) t.accept = accept;
        if (note !== undefined) t.note = note;
        if (w && !t.workers.includes(w.id)) t.workers.push(w.id);
        const st = String(body.status || '');
        const taskNote = note !== undefined ? String(note).slice(0, 500) : '';
        const needUser = st === 'need_user' || (!body.silent && /\[NEED_APPROVAL\]/i.test(taskNote));
        if (needUser) {
          t.status = 'need_user';
          t.needApproval = { at: now, note: taskNote || ((t.needApproval && t.needApproval.note) || ''), ...(w ? { by: w.id } : {}) };
        } else if (st) {
          t.status = st;
          if (st !== 'need_user') delete t.needApproval;
        }
        t.updatedAt = now;
        if (!body.silent) {
          const noteStr = note ? String(note).slice(0, 500) : (st ? '更新状态为 ' + t.status : '更新了任务内容');
          t.log.push({ at: now, status: t.status, note: noteStr, by: w ? w.id : '' });
        }
        saveMisc(d);
        return sendJson(res, 200, { ok: true, created: false, task: t, ...(w ? { worker: w, you: { id: w.id, name: w.name } } : {}) });
      }
      // 更新任务状态 + 记录: POST /status {taskId|id, worker?|workerId?|ai?, status?, note?}
      if (rest[0] === 'status' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 1024 * 1024)).toString('utf8'));
        const d = loadMisc(); const now = new Date().toISOString();
        const id = String(body.taskId || body.id || '');
        const t = d.tasks.find(x => x.id === id);
        if (!t) return sendJson(res, 404, { ok: false, error: '找不到任务: ' + (id || '(没传 taskId)') + '; 先 GET state.json 看 tasks 里的 id' });
        const st = String(body.status || '');
        wf.transition(ownerProject(d,t,body.projectId),t,st,body,miscWorkerRef(body));
        if (st && !MISC_STATUS.includes(st)) return sendJson(res, 400, { ok: false, error: 'status 只能是: ' + MISC_STATUS.join(' / ') });
        const wref = miscWorkerRef(body);
        const w = wref ? miscResolveWorker(d, wref, body.workerNote) : null;
        if(w)wf.requireOwner(ownerProject(d,t,body.projectId),t,w.name);
        if (w && t.claimedBy && t.claimedBy.toLowerCase() !== String(w.name).toLowerCase()) {
          return sendJson(res, 409, { ok: false, error: `这个任务已被领用员工「${t.claimedBy}」领了，不是给你（${w.name}）的，不要动它` });
        }
        if (w && !t.workers.includes(w.id)) t.workers.push(w.id);
        const noteStr = String(body.note || '');
        const needUser = st === 'need_user' || /\[NEED_APPROVAL\]/i.test(noteStr);
        if (needUser) {
          t.status = 'need_user';
          t.needApproval = { at: now, note: noteStr.slice(0, 500), ...(w ? { by: w.id } : {}) };
        } else {
          if (st) t.status = st;
          if (st && st !== 'need_user') delete t.needApproval;
        }
        t.log.push({ at: now, status: t.status, note: noteStr.slice(0, 2000) || (st ? '更新状态为 ' + t.status : '记录'), by: w ? w.id : '' });
        t.updatedAt = now;
        saveMisc(d);
        return sendJson(res, 200, { ok: true, task: t, ...(w ? { worker: w, you: { id: w.id, name: w.name } } : {}) });
      }
      if (rest[0] === 'task-delete' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8'));
        const d = loadMisc(); const id = String(body.id || body.taskId || '');
        const t=d.tasks.find(t=>t.id===id);if(!t)wf.fail('任务不存在');
        const p=ownerProject(d,t,body.projectId);wf.checkOpen(p);if(p.tasks.some(x=>x.dependsOn?.includes(id)))wf.fail('该任务仍被依赖');
        d.tasks = d.tasks.filter(t => t.id !== id);
        saveMisc(d);
        return sendJson(res, 200, { ok: true });
      }
      if (rest[0] === 'file-delete' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8'));
        const d = loadMisc(); const t = d.tasks.find(x => x.id === String(body.taskId || body.id || ''));
        if (!t) return sendJson(res, 404, { ok: false, error: '找不到任务' });
        wf.checkOpen(ownerProject(d,t,body.projectId));t.files = (t.files || []).filter(f => f.path !== body.path);
        t.updatedAt = new Date().toISOString();
        saveMisc(d);
        return sendJson(res, 200, { ok: true });
      }
      // 回传文件 (任意类型): POST /upload?taskId=&worker=&kind=&name=&note=
      //   1) 请求体 = 文件原始内容 (curl --data-binary @file) -> 单个文件
      //   2) 请求体 = JSON {taskId, worker, files:[{name, kind?, note?, content_base64? | base64? | content?}]} -> 可一次多个 (content 为文本, 其余为 base64)
      if (rest[0] === 'upload' && req.method === 'POST') {
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        const q = url.searchParams;
        let taskId = String(q.get('taskId') || q.get('id') || '');
        let workerRef = String(q.get('worker') || q.get('workerId') || q.get('ai') || '');
        let kindName = safeName(q.get('kind') || 'file');
        let note = String(q.get('note') || '').slice(0, 500);
        const items = [];
        if (ct.includes('application/json')) {
          const body = JSON.parse((await readBody(req)).toString('utf8'));
          taskId = String(body.taskId || body.id || taskId);
          workerRef = miscWorkerRef(body) || workerRef;
          const arr = Array.isArray(body.files) ? body.files : [body];
          for (const f of arr) {
            if (!f || typeof f !== 'object') continue;
            const b64 = typeof f.content_base64 === 'string' ? f.content_base64 : (typeof f.base64 === 'string' ? f.base64 : (typeof f.contentBase64 === 'string' ? f.contentBase64 : ''));
            let buf = null;
            if (b64) buf = Buffer.from(b64.replace(/^data:[^,]*,/, ''), 'base64');
            else if (typeof f.content === 'string') buf = Buffer.from(f.content, 'utf8');
            else if (typeof f.text === 'string') buf = Buffer.from(f.text, 'utf8');
            if (!buf) continue;
            items.push({ name: safeName(f.name || f.filename || 'file.bin'), kind: safeName(f.kind || body.kind || kindName), note: String(f.note || body.note || '').slice(0, 500), buf });
          }
          if (!items.length) return sendJson(res, 400, { ok: false, error: '没有可保存的文件: 每个文件需要 name + content_base64 (或 content 纯文本)' });
        } else {
          const raw = await spool(req,res,DATA);
          if (!raw.length) return sendJson(res, 400, { ok: false, error: '请求体是空的: 把文件内容放请求体 (curl --data-binary @文件), 或发 JSON {name, content_base64}' });
          items.push({ name: safeName(q.get('name') || 'file.bin'), kind: kindName, note, buf: raw });
        }
        const d = loadMisc(); const now = new Date().toISOString();
        const w = workerRef ? miscResolveWorker(d, workerRef) : null;
        let t = taskId ? d.tasks.find(x => x.id === taskId) : null;
        if(t)wf.checkOpen(ownerProject(d,t,q.get("projectId")));if (taskId && !t) return sendJson(res, 404, { ok: false, error: '找不到任务: ' + taskId + '; 先 GET state.json 看 tasks 里的 id (传文件必须带已存在的 taskId)' });
        if (!t) return sendJson(res, 400, { ok: false, error: '缺少 taskId (要传到哪个任务): 先建任务 POST /task, 再带 taskId 传文件' });
        const parent=ownerProject(d,t,q.get('projectId'));wf.checkRunning(parent.paused&&t.claimedBy?{...parent,paused:false}:parent);wf.requireOwner(parent,t,w?.name);if(t.status==='done')wf.fail('任务已完成');
        if (w && t.claimedBy && t.claimedBy.toLowerCase() !== String(w.name).toLowerCase()) {
          return sendJson(res, 409, { ok: false, error: `这个任务已被领用员工「${t.claimedBy}」领了，不是给你（${w.name}）的，不要往这里传文件` });
        }
        if (w && !t.workers.includes(w.id)) t.workers.push(w.id);
        const dir = path.join(DATA, 'uploads', 'misc', t.id);
        fs.mkdirSync(dir, { recursive: true });
        const added = [];
        for (const it of items) {
          const file = `${it.kind}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${it.name}`;
          if(it.buf.save)it.buf.save(path.join(dir,file));else fs.writeFileSync(path.join(dir, file), it.buf);
          const rel = `uploads/misc/${t.id}/${file}`;
          const meta = { kind: it.kind, name: it.name,author:w?.name||t.claimedBy||'老板', path: rel, size: it.buf.length, at: now, ...(it.note ? { note: it.note } : {}), ...(w ? { by: w.id } : {}) };
          t.files.push(meta);
          added.push({ ...meta, url: `${base}/files/${rel}` });
        }
        t.updatedAt = now;
        t.log.push({ at: now, status: t.status, note: `回传 ${added.length} 个文件：${added.map(a => a.name).join('、').slice(0, 300)}${note ? '（' + note + '）' : ''}`, by: w ? w.id : '' });
        saveMisc(d);
        return sendJson(res, 200, { ok: true, count: added.length, files: added, task: t, ...(w ? { worker: w, you: { id: w.id, name: w.name } } : {}) });
      }
      // ---- 领用员工: 自由名字抢单（原子）: POST /misc/claim-next {worker(如 AI工作员), taskId?, note?} ----
      if (rest[0] === 'claim-next' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 1024 * 1024)).toString('utf8'));
        const worker = wf.canonical(body.worker || body.name || body.ai || body.by || '').slice(0,40);
        if (!worker) return sendJson(res, 400, { ok: false, error: '缺少 worker（领用员工名字，如 AI工作员）' });
        const d = loadMisc(); const now = new Date().toISOString();
        const taskId = String(body.taskId || body.id || '');
        beat(worker);
        let t=taskId?d.tasks.find(x=>x.id===taskId):null;
        if(taskId&&!t)wf.fail('任务不存在');
        const pool=body.projectId?[selectProject(d,body.projectId)]:d.projects;
        const pick=t?null:wf.pick(pool,worker);const p=t?ownerProject(d,t,body.projectId):pick?.p;
        if(!t?.paused&&t?.claimedBy===worker&&t.status==='doing'&&wf.active(p))return sendJson(res,200,{ok:true,already:true,worker,task:t,projectId:p.id});
        verifyWorker(worker);
        t=t||pick?.t;
        if(!t)return sendJson(res,200,{ok:true,task:null,message:'没有可领取的子任务'});
        if(!wf.ready(p,t,worker))wf.fail('已领取、项目暂停或前置任务未通过');
        const w = miscResolveWorker(d, worker, body.workerNote || '');
        t.claimedBy = worker; t.claimedAt = now; t.status = 'doing';
        if (w && !t.workers.includes(w.id)) t.workers.push(w.id);
        t.log.push({ at: now, status: 'doing', note: '领用员工「' + worker + '」领取了任务' + (body.note ? '：' + String(body.note).slice(0, 200) : ''), by: w ? w.id : '' });
        t.updatedAt = now;
        saveMisc(d);
        return sendJson(res, 200, { ok: true, already: false, worker, task: t, ...(w ? { you: { id: w.id, name: w.name } } : {}), message: '领取成功，已改成 doing。做完把成果传回并改 review（其他 AI 看到已被领就会去领下一个）。' });
      }
      // ---- 释放领取: POST /misc/claim-release {taskId, worker?} ----
      if (rest[0] === 'claim-release' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8'));
        const d = loadMisc();
        const t = d.tasks.find(x => x.id === String(body.taskId || body.id || ''));
        if (!t) return sendJson(res, 404, { ok: false, error: '找不到任务' });
        wf.checkOpen(ownerProject(d,t,body.projectId));if(t.lease)wf.fail('执行中，暂不能交接');if(!['doing','blocked'].includes(t.status))wf.fail('仅能交接在做或暂停的子任务');
        if (!t.claimedBy) return sendJson(res, 200, { ok: true, already: true, task: t, message: '这个任务本来就没有被领取' });
        const who = String(body.worker || body.by || '').trim();
        if (who && t.claimedBy !== who) return sendJson(res, 409, { ok: false, error: '这个任务是「' + t.claimedBy + '」领的，不是 ' + who });
        const was = t.claimedBy; const now = new Date().toISOString();
        t.claimedBy = ''; t.claimedAt = '';
        t.status='todo';
        t.log.push({ at: now, status: t.status, note: '释放领用（原领用员工 ' + was + '）' + (who ? '，由 ' + who + ' 释放' : '，工作台手动释放') });
        t.updatedAt = now;
        saveMisc(d);
        return sendJson(res, 200, { ok: true, task: t, message: '已释放领用' });
      }
      // ---- 主管任务（其他任务板块全局一个）: 用户写总要求，CODEX 认领后拆子任务安排下去 ----
      // POST /misc/supervisor {requirement?, note?, status?, by?, reset?}
      if (rest[0] === 'supervisor' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 2 * 1024 * 1024)).toString('utf8'));
        if (body.status !== undefined && !SUP_STATUS.includes(String(body.status))) return sendJson(res, 400, { ok: false, error: 'status 只能是: ' + SUP_VALUES_HINT });
        const d = loadMisc(); const now = new Date().toISOString();
        const p=selectProject(d,body.projectId);guardSup(p,body);const sup=applySupervisorUpdate(p.supervisor,body,now);
        saveMisc(d);
        return sendJson(res, 200, { ok: true, supervisor: sup });
      }
      // POST /misc/supervisor-claim {by?} (默认 CODEX) -> 原子领取 + 返回 context（任务 / AI工作员清单）
      if (rest[0] === 'supervisor-claim' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8'));
        const d = loadMisc(); const now = new Date().toISOString();
        const p=selectProject(d,body.projectId);wf.checkOpen(p);if(p.mode==='owner'||!wf.active(p))wf.fail('项目未开放');const sup=p.supervisor;
        const r = applySupervisorClaim(sup, body, now);
        if (r.error) return sendJson(res, r.code, { ok: false, error: r.error, claimedBy: sup.claimedBy, status: sup.status, supervisor: sup });
        saveMisc(d);
        return sendJson(res, 200, { ok: true, already: r.already, by: r.by, supervisor: sup, context: supervisorCtx('misc', {workers:d.workers,tasks:p.tasks}),
          message: (sup.requirement.trim() ? '' : '注意：主管任务的 requirement 还是空的，请先提醒用户在页面填总要求或按已有任务判断。') + '已领取主管任务。按 supervisor.requirement 把工作拆成子任务，用 POST ' + base + '/task 创建（worker 填 "CODEX" 或留空，别填执行员工的名字；员工自己去 claim-next 抢单）；完成后 POST ' + base + '/supervisor {status:"done", by, note}。' });
      }
      // 下载/查看回传的文件: /misc/files/<相对路径>
      if (rest[0] === 'files' && req.method === 'GET') {
        return sendDataFile(req, res, rest.slice(1).join('/'));
      }
      return send(res, 404, 'not found');
    }

    // ---- 页面 ----
    if (rest.length === 0 && req.method === 'GET') {
      if (rootMode) return send(res, 200, injectAuth(readPage('chooser.html')), MIME['.html']);
      const file = kind === 'code' ? 'code.html' : 'index.html';
      return send(res, 200, injectAuth(readPage(file)), MIME['.html']);
    }
    // ---- 给 AI工作员 看的说明 ----
    if (rest[0] === 'guide' && req.method === 'GET') {
      return send(res, 200, renderGuide(kind, base, req), MIME['.md']);
    }
    // ---- 读状态 ----
    if (rest[0] === 'state.json' && req.method === 'GET') {beat(url.searchParams.get('ai'));const d=loadState(kind);return sendJson(res,200,{...d,control:control(),projects:d.projects.map(publicView)});}
    // ---- 保存状态 (工作台界面编辑用) ----
    if (rest[0] === 'state.json' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 5 * 1024 * 1024)).toString('utf8'));
      if (!body || !Array.isArray(body.projects)) return sendJson(res, 400, { ok: false, error: '格式不对' });
      saveState(kind, mergeState(kind, body)); return sendJson(res, 200, { ok: true });
    }
    // ---- 更新镜头/任务状态: POST /status {projectId, shotId|taskId, workerId?, status, note} ----
    if (rest[0] === 'status' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString('utf8'));
      const { projectId, status, note } = body;
      const workerId = String(body.workerId || body.by || body.worker || body.ai || '');
      const itemId = ITEM_ID_KEYS.map(k => body[k]).find(Boolean) || '';
      const key = ITEMS_KEY[kind];
      const state = loadState(kind);
      const proj = state.projects.find(p => p.id === projectId);
      const item = proj?.[key].find(s => s.id === itemId);
      if (!item) return sendJson(res, 404, { ok: false, error: '找不到项目或镜头/任务' });
      // 状态只允许固定值, 不接受随意写的字符串
      wf.requireOwner(proj,item,workerId);
      wf.transition(proj,item,status,body,workerId);
      const OK_STATUS = kind === 'drama' ? ['review','todo', 'frames', 'approved', 'doing', 'done', 'blocked', 'need_user'] : ['todo', 'doing', 'review', 'done', 'blocked', 'need_user'];
      if (status !== undefined && status !== null && String(status) !== '' && !OK_STATUS.includes(String(status))) {
        return sendJson(res, 400, { ok: false, error: 'status 只能用固定值: ' + OK_STATUS.join(' / ') + '（收到: ' + status + '）' });
      }
      if (kind === 'code' && workerId) {
        const w = (proj.workers || []).find(x => x.id === workerId);
        const isClaimer = !w && item.claimedBy && item.claimedBy === workerId; // 自由名字的领用员工（如 AI工作员）
        if (!w && !isClaimer) return sendJson(res, 404, { ok: false, error: '找不到这个 AI工作员: ' + workerId + '（如果你是用领用员工名字抢单的，请把 worker 填成领用员工名字）' });
        if (!isClaimer) {
          if (item.claimedBy && item.claimedBy !== w.name) return sendJson(res, 409, { ok: false, error: `这个任务已被领用员工「${item.claimedBy}」领了，不是给你（${w.name}）的，不要动它` });
          if (item.assignee && item.assignee !== workerId) {
            const owner = (proj.workers || []).find(x => x.id === item.assignee);
            return sendJson(res, 409, { ok: false, error: `这个任务分配给了 ${owner?.name || item.assignee}, 不是给你 (${workerId}) 的, 不要动它` });
          }
          if (!item.assignee) item.assignee = workerId; // 认领未分配的任务时自动归到名下
          if (!item.claimedBy) { item.claimedBy = w.name; item.claimedAt = item.claimedAt || new Date().toISOString(); }
        }
      }
      // 领用员工（自由名字）已经被别人领走: 别的 AI 不能改它的状态
      if (kind !== 'code' && workerId && item.claimedBy && item.claimedBy.toLowerCase() !== workerId.toLowerCase()) {
        return sendJson(res, 409, { ok: false, error: `这个${kind === 'drama' ? '镜头' : '任务'}已被领用员工「${item.claimedBy}」领了，不是给你（${workerId}）的，不要动它` });
      }
      const nowIso = new Date().toISOString();
      const needUser = String(status || '') === 'need_user' || /\[NEED_APPROVAL\]/i.test(String(note || ''));
      if (needUser) {
        item.status = 'need_user';
        item.needApproval = { at: nowIso, note: String(note || '').slice(0, 500), ...(workerId ? { by: workerId } : {}) };
      } else {
        if (status) item.status = status;
        if (status && status !== 'need_user') delete item.needApproval;
      }
      item.log = item.log || [];
      item.log.push({ at: nowIso, status: item.status, note: note || '', ...(workerId ? { by: workerId } : {}) });
      saveState(kind, state);
      return sendJson(res, 200, { ok: true, [kind === 'code' ? 'task' : 'shot']: item });
    }
    // ---- 代码工作台: AI工作员 上报额度用量 (token/本周免费额度 百分比 + 重置时间) ----
    // POST /worker-quota {projectId?, workerId, used?, remaining?, extraUsed?, resetAt?, note?}
    if (rest[0] === 'worker-quota' && req.method === 'POST') {
      if (kind !== 'code') return sendJson(res, 400, { ok: false, error: '只有代码工作台支持 /worker-quota' });
      const body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8'));
      const workerId = String(body.workerId || body.id || body.worker || '');
      if (!workerId) return sendJson(res, 400, { ok: false, error: '缺少 workerId (你的 AI工作员 id)' });
      const state = loadState('code');
      const proj = (body.projectId ? state.projects.find(p => p.id === body.projectId) : null)
        || state.projects.find(p => (p.workers || []).some(w => w.id === workerId));
      if (!proj) return sendJson(res, 404, { ok: false, error: '找不到项目 (带 projectId 或核对 workerId)' });
      const w = (proj.workers || []).find(x => x.id === workerId);
      if (!w) return sendJson(res, 404, { ok: false, error: '找不到这个 AI工作员: ' + workerId });
      const q = applyQuota(w, body, String(body.by || w.name || ''));
      if (!q) return sendJson(res, 400, { ok: false, error: QUOTA_FIELDS_HINT });
      saveState('code', state);
      return sendJson(res, 200, { ok: true, projectId: proj.id, worker: { id: w.id, name: w.name, quota: w.quota }, message: '额度已更新' });
    }
    // ---- 代码工作台: 认领自己名下下一个待做任务 (多个 AI工作员 并行时用, 原子操作) ----
    // POST /claim {projectId?, workerId, note?}
    if (rest[0] === 'claim' && req.method === 'POST') {
      if (kind !== 'code') return sendJson(res, 400, { ok: false, error: '只有代码工作台支持 /claim 认领任务' });
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString('utf8'));
      const workerId = String(body.workerId || '');
      if (!workerId) return sendJson(res, 400, { ok: false, error: '缺少 workerId (你的 AI工作员 id)' });
      const state = loadState('code');
      let proj = body.projectId ? state.projects.find(p => p.id === body.projectId) : null;
      if (body.projectId && !proj) return sendJson(res, 404, { ok: false, error: '找不到项目: ' + body.projectId });
      if (!proj) proj = state.projects.find(p => (p.workers || []).some(w => w.id === workerId));
      const worker = proj?.workers.find(w => w.id === workerId);
      if (!proj || !worker) return sendJson(res, 404, { ok: false, error: '找不到这个 AI工作员, 请核对 workerId: ' + workerId });
      if(!wf.running(proj))wf.fail('该项目不可领取');
      const brief = { id: proj.id, name: proj.name, repo: proj.repo || '', rules: proj.rules || '' };
      const wBrief = { id: worker.id, name: worker.name, role: worker.role || '' };
      const mine=proj.tasks.filter(t=>wf.key(wf.target(proj,t))===wf.key(worker.name));
      const doing = mine.find(t => !t.paused && t.status === 'doing');
      if (doing) {
        return sendJson(res, 200, { ok: true, project: brief, worker: wBrief, task: doing, already: true,
          message: '你已有一个在做的任务, 先把它做完, 不要重复认领。' });
      }
      verifyWorker(worker.name);beat(worker.name);const next=mine.find(t=>wf.ready(proj,t,worker.name));
      if (next) {
        const nowClaim = new Date().toISOString();
        next.status = 'doing';
        next.claimedBy = worker.name; next.claimedAt = nowClaim;
        next.log = next.log || [];
        next.log.push({ at: nowClaim, status: 'doing', note: body.note || '认领任务', by: workerId });
        saveState('code', state);
        return sendJson(res, 200, { ok: true, project: brief, worker: wBrief, task: next, already: false,
          message: '任务已认领并改成 doing, 开始做吧。做完传回文件并改成 review。' });
      }
      let message = '你负责的任务都已完成, 没有新任务。';
      if (!mine.length) message = '还没有分配给你的任务, 请让用户在工作台把任务分配给你。';
      else if (mine.some(t => t.status === 'review')) message = '你的任务在等待用户验收, 先不要开新任务。';
      else if (mine.some(t => t.status === 'blocked')) message = '你有任务卡住了, 看一下任务 log 里的原因并联系用户。';
      return sendJson(res, 200, { ok: true, project: brief, worker: wBrief, task: null, already: false, message });
    }
    // ---- 领用员工: 自由名字抢单（原子）: POST /<kind>/claim-next {projectId?, worker(领用员工名字, 如 AI工作员), taskId?/shotId?, note?} ----
    // 服务器单线程 + 同步读改写: 第一个请求写入 claimedBy 后, 第二个请求看到的已被领走, 自动去领下一个
    if (rest[0] === 'claim-next' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString('utf8'));
      const worker = wf.canonical(body.worker || body.name || body.ai || body.by || '').slice(0,40);
      if (!worker) return sendJson(res, 400, { ok: false, error: '缺少 worker（领用员工名字，如 AI工作员）' });
      const state = loadState(kind);
      const key = ITEMS_KEY[kind];
      const rkey = kind === 'code' ? 'task' : 'shot';
      const taskId = String(body.taskId || body.shotId || body.id || '');
      let proj = body.projectId ? state.projects.find(p => p.id === body.projectId) : null;
      if (body.projectId && !proj) return sendJson(res, 404, { ok: false, error: '找不到项目: ' + body.projectId });
      if (!proj && taskId) proj = state.projects.find(p => (p[key] || []).some(x => x.id === taskId));
      if (!proj) return sendJson(res, 400, { ok: false, error: '缺少 projectId（要领取哪个项目里的任务）' });
      beat(worker);
      let item=taskId?wf.items(proj).find(x=>x.id===taskId):wf.pick([proj],worker)?.t;
      if(taskId&&!item)wf.fail('子任务不存在');
      if(!item?.paused&&item?.claimedBy===worker&&item.status==='doing'&&wf.active(proj))return sendJson(res,200,{ok:true,already:true,worker,[rkey]:item,task:item});
      verifyWorker(worker);
      if(!item)return sendJson(res,200,{ok:true,task:null,shot:null,message:'没有可领取的子任务'});
      if(!wf.ready(proj,item,worker))wf.fail('已领取、项目暂停或前置任务未通过');
      const now = new Date().toISOString();
      item.claimedBy = worker; item.claimedAt = now; item.status = 'doing';
      item.log = item.log || [];
      item.log.push({ at: now, status: 'doing', note: '领用员工「' + worker + '」领取了任务' + (body.note ? '：' + String(body.note).slice(0, 200) : ''), by: worker });
      saveState(kind, state);
      return sendJson(res, 200, { ok: true, already: false, worker, project: { id: proj.id, name: proj.name }, [rkey]: item, task: item, shot: item, message: '领取成功，已改成 doing。做完把成果传回并改 review（其他 AI 看到已被领就会去领下一个）。' });
    }
    // ---- 释放领取: POST /<kind>/claim-release {projectId?, taskId|shotId, worker?} ----
    if (rest[0] === 'claim-release' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8'));
      const state = loadState(kind);
      const key = ITEMS_KEY[kind];
      const rkey = kind === 'code' ? 'task' : 'shot';
      const projectId = String(body.projectId || '');
      const itemId = String(body.taskId || body.shotId || body.id || '');
      const proj = state.projects.find(p => p.id === projectId) || state.projects.find(p => (p[key] || []).some(x => x.id === itemId));
      const item = proj && (proj[key] || []).find(x => x.id === itemId);
      if (!item) return sendJson(res, 404, { ok: false, error: '找不到任务/镜头: ' + itemId });
      wf.checkOpen(proj);if(item.lease)wf.fail('执行中，暂不能交接');if(!['doing','blocked'].includes(item.status))wf.fail('仅能交接在做或暂停的子任务');
      if (!item.claimedBy) return sendJson(res, 200, { ok: true, already: true, [rkey]: item, message: '这个任务本来就没有被领取' });
      const who = String(body.worker || body.by || '').trim();
      if (who && item.claimedBy !== who) return sendJson(res, 409, { ok: false, error: '这个任务是「' + item.claimedBy + '」领的，不是 ' + who });
      const was = item.claimedBy;
      item.claimedBy = ''; item.claimedAt = '';
      item.status='todo';if(kind==='code')item.assignee='';
      item.log = item.log || [];
      item.log.push({ at: new Date().toISOString(), status: item.status, note: '释放领用（原领用员工 ' + was + '）' + (who ? '，由 ' + who + ' 释放' : '，工作台手动释放') });
      saveState(kind, state);
      return sendJson(res, 200, { ok: true, [rkey]: item, message: '已释放领用' });
    }
    // ---- 删除镜头/任务: POST /<kind>/shot-delete | /task-delete {projectId, shotId|taskId} ----
    if (rest[0] === (kind === 'code' ? 'task-delete' : 'shot-delete') && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8'));
      const state = loadState(kind);
      const key = ITEMS_KEY[kind];
      const proj = state.projects.find(p => p.id === body.projectId);
      const itemId = String(body.taskId || body.shotId || body.id || '');
      if (!proj) return sendJson(res, 404, { ok: false, error: '找不到项目: ' + (body.projectId || '(缺 projectId)') });
      wf.checkOpen(proj);if(wf.items(proj).some(t=>t.dependsOn?.includes(itemId)))wf.fail('此任务仍被依赖');
      const before = (proj[key] || []).length;
      proj[key] = (proj[key] || []).filter(x => x.id !== itemId);
      if (proj[key].length === before) return sendJson(res, 404, { ok: false, error: '找不到任务/镜头: ' + itemId });
      saveState(kind, state);
      return sendJson(res, 200, { ok: true });
    }
    // ---- 主管任务（每个项目一个）: 用户写总要求，CODEX 认领后拆子任务安排下去 ----
    // POST /<kind>/supervisor {projectId, requirement?, note?, status?, by?, reset?}
    if (rest[0] === 'supervisor' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 2 * 1024 * 1024)).toString('utf8'));
      if (body.status !== undefined && !SUP_STATUS.includes(String(body.status))) return sendJson(res, 400, { ok: false, error: 'status 只能是: ' + SUP_VALUES_HINT });
      const state = loadState(kind);
      const proj = state.projects.find(p => p.id === body.projectId);
      if (!proj) return sendJson(res, 404, { ok: false, error: '找不到项目: ' + (body.projectId || '(缺 projectId)') });
      const now = new Date().toISOString();
      guardSup(proj,body);const sup = applySupervisorUpdate(proj.supervisor = normSupervisor(proj.supervisor), body, now);
      saveState(kind, state);
      return sendJson(res, 200, { ok: true, supervisor: sup });
    }
    // POST /<kind>/supervisor-claim {projectId, by?} (默认 CODEX) -> 原子领取 + 返回 context（当前任务 / 工作员清单）
    if (rest[0] === 'supervisor-claim' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8'));
      const state = loadState(kind);
      const proj = state.projects.find(p => p.id === body.projectId);
      if (!proj) return sendJson(res, 404, { ok: false, error: '找不到项目: ' + (body.projectId || '(缺 projectId)') });
      const now = new Date().toISOString();
      wf.checkOpen(proj);if(proj.mode==='owner'||!wf.active(proj))wf.fail('项目未开放');const sup = proj.supervisor = normSupervisor(proj.supervisor);
      const r = applySupervisorClaim(sup, body, now);
      if (r.error) return sendJson(res, r.code, { ok: false, error: r.error, claimedBy: sup.claimedBy, status: sup.status, supervisor: sup });
      saveState(kind, state);
      const sub = kind === 'code' ? ('POST ' + base + '/task') : ('POST ' + base + '/shot');
      return sendJson(res, 200, { ok: true, already: r.already, by: r.by, supervisor: sup, context: supervisorCtx(kind, state, proj.id),
        message: (sup.requirement.trim() ? '' : '注意：主管任务的 requirement 还是空的，请先提醒用户在页面填总要求或按已有任务判断。') + '已领取主管任务。按 supervisor.requirement 把工作拆成子任务，用 ' + sub + ' 创建（要指定员工就填 assignee/worker 名字，不填就留给 AI 们抢单）；完成后 POST ' + base + '/supervisor {projectId, status:"done", by, note}。' });
    }
    // ---- 建/改任务（代码模块，主管 CODEX 或用户/AI 用）: POST /code/task {projectId, taskId?, title, desc?, scope?, accept?, note?, assignee?|worker?, status?, by?} ----
    if (kind === 'code' && rest[0] === 'task' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 2 * 1024 * 1024)).toString('utf8'));
      const state = loadState('code'); const now = new Date().toISOString();
      const proj = state.projects.find(p => p.id === body.projectId);
      if (!proj) return sendJson(res, 404, { ok: false, error: '找不到项目: ' + (body.projectId || '(缺 projectId)') });
      const by = String(body.by || body.creator || '').trim().slice(0, 40);
      const id = String(body.taskId || body.id || '');
      let t = id ? proj.tasks.find(x => x.id === id) : null;
      wf.checkOpen(proj);
      if(id&&!t)wf.fail('子任务不存在');
      if(!t){
       if(body.status&&body.status!=='todo')wf.fail('新任务必须从待做开始');
       const old=proj.tasks.find(x=>(body.step&&wf.key(x.step)===wf.key(body.step))||(body.title&&wf.key(x.title)===wf.key(body.title)));
       if(old)return sendJson(res,200,{ok:true,created:false,task:old});
      }else wf.transition(proj,t,body.status,body,by);
      const created = !t;
      if (created) {
        if (!String(body.title || body.desc || body.description || '').trim()) return sendJson(res, 400, { ok: false, error: '请给 title (任务名) 或 desc (需求说明)' });
        t = { id: 't-' + crypto.randomBytes(4).toString('hex'), title: '', scope: '', desc: '', accept: '', note: '', assignee: '', claimedBy: '', claimedAt: '', status: 'todo', files: [], log: [], createdAt: now, updatedAt: now };
        if(proj.mode==='owner'&&body.executor==='cli')wf.fail('禁止主管执行');if(body.assignedName)wf.staffed(body.assignedName);wf.assign(t,body.assignedName,body.executor);t.step=String(body.step||'');proj.tasks.push(t);
      }
      wf.deps(proj,t,body.dependsOn);
      if (body.title !== undefined && String(body.title).trim()) t.title = String(body.title).trim().slice(0, 120);
      const txt = (k, v, max) => { if (v !== undefined && v !== null) t[k] = String(v).slice(0, max); };
      txt('scope', body.scope, 500); txt('desc', body.desc !== undefined ? body.desc : body.description, 20000); txt('accept', body.accept, 8000); txt('note', body.note, 8000);
      if (created && !t.title) t.title = (String(body.desc || body.description || '').split('\n')[0] || '未命名任务').trim().slice(0, 60) || '未命名任务';
      if (body.assignee !== undefined || body.workerId !== undefined || body.worker !== undefined) {
        const raw = String(body.assignee ?? body.workerId ?? body.worker ?? '').trim();
        if (!raw) t.assignee = '';
        else {
          let w = proj.workers.find(x => x.id === raw) || proj.workers.find(x => (x.name || '').toLowerCase() === raw.toLowerCase());
          if (!w) { w = { id: 'w-' + crypto.randomBytes(3).toString('hex'), name: raw.replace(/\s+/g, ' ').slice(0, 60), role: '', note: '' }; proj.workers.push(w); }
          t.assignee = w.id;
        }
      }
      if (body.status !== undefined && body.status !== null && String(body.status) !== '' && !['todo', 'doing', 'review', 'done', 'blocked', 'need_user'].includes(String(body.status))) {
        return sendJson(res, 400, { ok: false, error: 'status 只能用固定值: todo / doing / review / done / blocked / need_user（收到: ' + body.status + '）' });
      }
      if (body.status !== undefined && String(body.status) !== '') t.status = String(body.status);
      t.updatedAt = now;
      t.log = t.log || [];
      t.log.push({ at: now, status: t.status, note: (by ? '主管 ' + by + ' ' : '') + (created ? '创建了任务' : '更新了任务'), ...(by ? { by } : {}) });
      saveState('code', state);
      return sendJson(res, 200, { ok: true, created, task: t, project: { id: proj.id, name: proj.name } });
    }
    // ---- 加/改镜头（短剧模块，主管 CODEX 或用户/AI 用）: POST /drama/shot {projectId, shotId?, title, duration?, scene?, dialogue?, prompt?, note?, status?, by?} ----
    if (kind === 'drama' && rest[0] === 'shot' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 2 * 1024 * 1024)).toString('utf8'));
      const state = loadState('drama'); const now = new Date().toISOString();
      const proj = state.projects.find(p => p.id === body.projectId);
      if (!proj) return sendJson(res, 404, { ok: false, error: '找不到项目: ' + (body.projectId || '(缺 projectId)') });
      const by = String(body.by || body.creator || '').trim().slice(0, 40);
      const id = String(body.shotId || body.id || '');
      let s = id ? proj.shots.find(x => x.id === id) : null;
      wf.checkOpen(proj);
      if(id&&!s)wf.fail('子任务不存在');
      if(!s){
       if(body.status&&body.status!=='todo')wf.fail('新任务必须从待做开始');
       const old=proj.shots.find(x=>(body.step&&wf.key(x.step)===wf.key(body.step))||(body.title&&wf.key(x.title)===wf.key(body.title)));
       if(old)return sendJson(res,200,{ok:true,created:false,shot:old});
      }else wf.transition(proj,s,body.status,body,by);
      const created = !s;
      if (created) {
        if (!String(body.title || body.scene || body.dialogue || '').trim()) return sendJson(res, 400, { ok: false, error: '请给 title (镜头名) 或 scene/dialogue' });
        s = { id: 's-' + crypto.randomBytes(4).toString('hex'), title: '', duration: '', scene: '', dialogue: '', prompt: '', note: '', status: 'todo', claimedBy: '', claimedAt: '', files: [], log: [], createdAt: now, updatedAt: now };
        if(body.assignedName)wf.staffed(body.assignedName);wf.assign(s,body.assignedName);if(s.executor==='cli')wf.fail('镜头请交给工作员');s.step=String(body.step||'');proj.shots.push(s);
      }
      wf.deps(proj,s,body.dependsOn);
      if (body.title !== undefined && String(body.title).trim()) s.title = String(body.title).trim().slice(0, 120);
      for (const [k, max] of [['duration', 40], ['scene', 8000], ['dialogue', 8000], ['prompt', 12000], ['note', 4000]]) if (body[k] !== undefined && body[k] !== null) s[k] = String(body[k]).slice(0, max);
      if (created && !s.title) s.title = '镜' + proj.shots.length;
      if (body.status !== undefined && body.status !== null && String(body.status) !== '' && !['todo', 'frames', 'approved', 'doing', 'done', 'blocked', 'need_user'].includes(String(body.status))) {
        return sendJson(res, 400, { ok: false, error: 'status 只能用固定值: todo / frames / approved / doing / done / blocked / need_user（收到: ' + body.status + '）' });
      }
      if (body.status !== undefined && String(body.status) !== '') s.status = String(body.status);
      s.updatedAt = now;
      s.log = s.log || [];
      s.log.push({ at: now, status: s.status, note: (by ? '主管 ' + by + ' ' : '') + (created ? '创建了镜头' : '更新了镜头'), ...(by ? { by } : {}) });
      saveState('drama', state);
      return sendJson(res, 200, { ok: true, created, shot: s, project: { id: proj.id, name: proj.name } });
    }
    // ---- 删除 AI工作员: POST /code/worker-delete {projectId, workerId} (名下任务变未分配, 任务保留) ----
    if (kind === 'code' && rest[0] === 'worker-delete' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8'));
      const state = loadState('code');
      const proj = state.projects.find(p => p.id === body.projectId);
      const wid = String(body.workerId || body.id || '');
      if (!proj) return sendJson(res, 404, { ok: false, error: '找不到项目' });
      if (!(proj.workers || []).some(w => w.id === wid)) return sendJson(res, 404, { ok: false, error: '找不到这个 AI工作员' });
      proj.workers = proj.workers.filter(w => w.id !== wid);
      for (const t of (proj.tasks || [])) if (t.assignee === wid) t.assignee = '';
      saveState('code', state);
      return sendJson(res, 200, { ok: true });
    }
    // ---- 代码工作台: 分配任务给 AI工作员 (工作台下拉框用) POST /assign {projectId, taskId, workerId} ----
    if (rest[0] === 'assign' && req.method === 'POST') {
      if (kind !== 'code') return sendJson(res, 400, { ok: false, error: '只有代码工作台支持分配任务' });
      const { projectId, taskId, workerId } = JSON.parse((await readBody(req, 1024 * 1024)).toString('utf8'));
      const state = loadState('code');
      const proj = state.projects.find(p => p.id === projectId);
      const task = proj?.tasks.find(t => t.id === taskId);
      if (!task) return sendJson(res, 404, { ok: false, error: '找不到项目或任务' });
      const wid = String(workerId || '');
      if (wid && !(proj.workers || []).some(w => w.id === wid)) return sendJson(res, 404, { ok: false, error: '找不到这个 AI工作员' });
      wf.checkOpen(proj);if(task.status!=='todo')wf.fail('只能改派待领取任务');wf.assign(task);task.assignee = wid;
      saveState('code', state);
      return sendJson(res, 200, { ok: true, task });
    }
    // ---- 删除项目素材/资料登记 (文件不删): POST /asset-delete {projectId, path} ----
    if (rest[0] === 'asset-delete' && req.method === 'POST') {
      const { projectId, path: assetPath } = JSON.parse((await readBody(req, 1024 * 1024)).toString('utf8'));
      const state = loadState(kind);
      const proj = state.projects.find(p => p.id === projectId);
      if (!proj) return sendJson(res, 404, { ok: false, error: '找不到项目' });
      proj.assets = (proj.assets || []).filter(a => a.path !== assetPath);
      saveState(kind, state);
      return sendJson(res, 200, { ok: true });
    }
    // ---- 上传素材: POST /upload?projectId=&shotId=|taskId=&workerId=&kind=&name=  (请求体=文件内容) ----
    if (rest[0] === 'upload' && req.method === 'POST') {
      const projectId = safeName(url.searchParams.get('projectId') || 'misc');
      const rawItemId = url.searchParams.get('shotId') || url.searchParams.get('taskId') || '';
      const itemId = rawItemId ? safeName(rawItemId) : '';
      const kindName = safeName(url.searchParams.get('kind') || 'file');
      const name = safeName(url.searchParams.get('name') || 'file.bin');
      const workerId = String(url.searchParams.get('workerId') || url.searchParams.get('by') || url.searchParams.get('worker') || '');
      const data = await spool(req,res,DATA);
      const key = ITEMS_KEY[kind];
      const state = loadState(kind);
      const proj = state.projects.find(p => p.id === projectId);
      const item = proj?.[key].find(s => s.id === itemId);
      wf.checkOpen(proj);
      if(itemId&&!item)wf.fail('任务不存在');
      if(item){wf.checkRunning(proj.paused&&item.claimedBy?{...proj,paused:false}:proj);wf.requireOwner(proj,item,workerId);if(item.status==='done')wf.fail('任务已完成')}
      if([projectId,itemId].some(x=>['.','..'].includes(x)))wf.fail('路径无效');
      const worker = (kind === 'code' && workerId && proj) ? (proj.workers || []).find(w => w.id === workerId) : null;
      const claimerOk = kind === 'code' && workerId && item && item.claimedBy && item.claimedBy === workerId;
      if (kind === 'code' && workerId && proj && !worker && !claimerOk) return sendJson(res, 404, { ok: false, error: '找不到这个 AI工作员: ' + workerId + '（用领用员工名字抢单的，请把 worker 填成领用员工名字）' });
      // 领用员工（如 AI工作员）已经领走的镜头/任务: 别的名字不能往里传文件
      if (kind !== 'code' && item && item.claimedBy && workerId && item.claimedBy.toLowerCase() !== workerId.toLowerCase()) {
        return sendJson(res, 409, { ok: false, error: `这个${kind === 'drama' ? '镜头' : '任务'}已被领用员工「${item.claimedBy}」领了，不是给你（${workerId}）的，不能往这里传文件` });
      }
      if (kind === 'code' && worker && item) {
        if (item.claimedBy && item.claimedBy !== worker.name) return sendJson(res, 409, { ok: false, error: `这个任务已被领用员工「${item.claimedBy}」领了，不是给你（${worker.name}）的，不能往这里传文件` });
        if (item.assignee && item.assignee !== workerId) {
          const owner = (proj.workers || []).find(w => w.id === item.assignee);
          return sendJson(res, 409, { ok: false, error: `这个任务分配给了 ${owner?.name || item.assignee}, 不是给你 (${workerId}) 的, 不能往这里传文件` });
        }
        if (!item.assignee) item.assignee = workerId;
        if (!item.claimedBy) { item.claimedBy = worker.name; item.claimedAt = new Date().toISOString(); }
      }
      const dir = path.join(DATA, 'uploads', projectId, itemId || '_project');
      fs.mkdirSync(dir, { recursive: true });
      const file = `${kindName}-${Date.now()}-${name}`;
      data.save(path.join(dir, file));
      const rel = `uploads/${projectId}/${itemId || '_project'}/${file}`;
      const meta = { kind: kindName, name,author:worker?.name||workerId||item?.claimedBy||'老板',size:data.length, path: rel, at: new Date().toISOString(), ...(worker ? { by: worker.id } : (claimerOk ? { by: workerId } : {})) };
      if (item) {
        item.files = item.files || [];
        item.files.push(meta);
        saveState(kind, state);
      } else if (proj) {
        // 没给镜头/任务 = 项目级素材/资料, 登记到项目 assets, 每个 AI工作员 都能读到
        proj.assets = proj.assets || [];
        proj.assets.push(meta);
        saveState(kind, state);
      }
      return sendJson(res, 200, { ok: true, path: rel, url: `${base}/files/${rel}` });
    }
    // ---- 读文件: /files/<相对路径> ----
    if (rest[0] === 'files' && req.method === 'GET') {
      return sendDataFile(req, res, rest.slice(1).join('/'));
    }
    return send(res, 404, 'not found');
  } catch (e) {
    return sendJson(res, e.statusCode||500, { ok: false, error: String(e.message || e) });
  }
});

server.listen(PORT, HOST, () => {
  const localUrl = `http://127.0.0.1:${PORT}/`;
  console.log('AI工作员 接力工作台已启动');
  console.log(`本机打开: ${localUrl}`);
  console.log(AUTH_ON ? `登录已开启: 账号 ${AUTH_USER}` : '登录未开启 (config.json 没有 user/pass)');
  if (process.env.WB_OPEN === '1' && process.platform === 'win32') exec(`start "" "${localUrl}"`);
});
