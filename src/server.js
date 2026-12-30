'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Agent, DATA, ARTS, PREFILL_PROFILES } = require('./agent');
const Sandbox = require('./sandbox');
const { stopShell } = require('./tools');

const PUBLIC = path.join(__dirname, '..', 'public');
const CONFIG = path.join(DATA, 'config.json');
const RUN = path.join(DATA, 'run.json');
const OPEN = process.argv.includes('--open');
const PREFERRED_PORT = 7860;
fs.mkdirSync(DATA, { recursive: true });

const DEFAULTS = {
  sandbox: Sandbox.settings(),
  baseUrl: 'http://127.0.0.1:1234', apiKey: '', model: '', cwd: os.homedir(), mode: 'ask',
  tools: { shell: true, files: true, artifact: true, web: true, computer: false, blender: true, subagent: true },
  toolPreset: 'auto', turboTools: 'auto', thinking: 'auto', moeFastSteps: false, maxTokens: 8192, temperature: 0.3, maxSteps: 40, shotWidth: 768,
  forgetSteps: true, prefillProfile: 'fast', warmup: true, recent: []
};
const THINK_LEVELS = new Set(['auto', 'off', 'none', 'on', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const normThink = v => (v === true || v === 'вкл') ? 'on' : (!v || v === 'выкл') ? 'off' : (THINK_LEVELS.has(String(v).toLowerCase()) ? String(v).toLowerCase() : 'off');
let config = Object.assign({}, DEFAULTS);
try { const saved = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); config = Object.assign(config, saved, { tools: Object.assign({}, DEFAULTS.tools, saved.tools), thinking: normThink(saved.thinking) }); } catch (e) { /* first run */ }
if (config.sandbox?.scope === 'full') config.sandbox = {...config.sandbox,scope:'computer',internet:false};
const saveConfig = () => fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2));

// ───────────── events
const clients = new Set();
function broadcast(type, data) {
  const chunk = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(chunk);
}
const agent = new Agent(config, broadcast, saveConfig);

function state() {
  const s = agent.session;
  return {
    config, models: agent.models, overhead: agent.overhead(), busy: agent.busy, approval: agent.approval,
    session: { id: s.id, title: s.title, ui: s.ui, artifacts: s.artifacts, stats: s.stats },
    ctx: agent.ctxCache[config.model] || null, home: os.homedir()
  };
}
let refreshing;
function refreshModels() {
  if (refreshing) return refreshing;
  const base = config.baseUrl;
  const lm = agent.lm;
  refreshing = (async () => {
    try {
      const models = await lm.models();
      if (config.baseUrl !== base || agent.busy) return agent.models;
      agent.models = models;
      agent.ctxCache = Object.create(null);
      for (const m of models) if (m.ctx) agent.ctxCache[m.id] = m.ctx;
      if (!models.some(m => m.id === config.model)) {
        const pick = models.find(m => m.key === config.model) || models.find(m => m.loaded) || models[0];
        if (pick) { config.model = pick.id; saveConfig(); }
      }
      const snapped = agent.snapThinkingToModel();
      if (snapped) saveConfig();
      broadcast('models', { models, model: config.model, ctx: agent.ctxCache[config.model] || null, online: true, overhead: agent.overhead() });
      if (snapped) broadcast('config', { config, overhead: agent.overhead(), ctx: agent.ctxCache[config.model] || null });
    } catch (e) {
      broadcast('models', { models: agent.models, model: config.model, online: false, error: e.message });
    } finally { refreshing = null; }
    return agent.models;
  })();
  return refreshing;
}

// ───────────── helpers
function body(req) {
  return new Promise((resolve, reject) => {
    const parts = []; let size = 0;
    req.on('data', d => { size += d.length; if (size > 40 * 1024 * 1024) { reject(new Error('too large')); req.destroy(); } else parts.push(d); });
    req.on('end', () => { try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}); } catch (e) { reject(e); } });
  });
}
const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.md': 'text/plain; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveFile(res, file, extraHeaders) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    const type = MIME[path.extname(file).toLowerCase()] || 'text/plain; charset=utf-8';
    res.writeHead(200, Object.assign({ 'content-type': type, 'cache-control': 'no-store' }, extraHeaders || {}));
    res.end(data);
  });
}
function setCwd(dir) {
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error('Папка не найдена: ' + dir);
  config.cwd = path.resolve(dir);
  config.recent = [config.cwd].concat((config.recent || []).filter(d => d !== config.cwd)).slice(0, 8);
  saveConfig();
  broadcast('config', { config, overhead: agent.overhead() });
}

const ALLOWED = ['sandbox', 'baseUrl', 'apiKey', 'model', 'mode', 'tools', 'toolPreset', 'turboTools', 'thinking', 'moeFastSteps', 'maxTokens', 'temperature', 'maxSteps', 'shotWidth', 'forgetSteps', 'prefillProfile', 'warmup'];

// ───────────── server
let token = crypto.randomBytes(18).toString('hex');
let port = 0;

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const host = req.headers.host || '';
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) { res.writeHead(403); return res.end(); }
  const p = url.pathname;

  if (req.method === 'GET' && !p.startsWith('/api/')) {
    if (p === '/') return serveFile(res, path.join(PUBLIC, 'index.html'));
    if (p.startsWith('/a/')) {
      const [, , sid, file] = p.split('/');
      const f = path.join(ARTS, String(sid).replace(/[^\w-]/g, ''), path.basename(decodeURIComponent(file || '')));
      return serveFile(res, f, { 'content-security-policy': "default-src * data: blob: 'unsafe-inline' 'unsafe-eval'; sandbox allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock" });
    }
    const f = path.join(PUBLIC, path.normalize(p).replace(/^([\\/]\.\.)+/, ''));
    if (!f.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
    return serveFile(res, f);
  }

  const auth = req.headers['x-token'] || url.searchParams.get('t');
  if (auth !== token) return send(res, 401, { error: 'bad token' });

  if (p === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`event: hello\ndata: ${JSON.stringify(state())}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); scheduleExit(); });
    return;
  }

  try {
    const b = req.method === 'POST' ? await body(req) : {};
    if (agent.busy && ['/api/new','/api/load','/api/delete','/api/compact','/api/bench','/api/pick-folder'].includes(p))
      return send(res, 409, { error: 'Дождись завершения задачи или нажми Esc' });
    switch (p) {
      case '/api/state': return send(res, 200, state());
      case '/api/models': return send(res, 200, { models: await refreshModels(), model: config.model });
      case '/api/config': {
        if (agent.busy && (config.mode === 'sandbox' || b.mode === 'sandbox' || Object.keys(b).some(k => k !== 'mode'))) return send(res, 409, { error: 'Для смены настроек заверши задачу' });
        if ('mode' in b && !['ask','auto','edits','sandbox'].includes(b.mode)) throw new Error('Неизвестный режим');
        if ('sandbox' in b) {
          const merged = {...config.sandbox,...b.sandbox};
          if (b.sandbox?.effort !== undefined && b.sandbox.effort !== config.sandbox.effort && b.sandbox.rounds == null)
            delete merged.rounds;
          b.sandbox = Sandbox.settings(merged);
        }
        if ('thinking' in b && (b.mode || config.mode) === 'sandbox') {
          b.sandbox = Sandbox.settings({...(b.sandbox || config.sandbox),effort:b.thinking,
            rounds:b.sandbox?.rounds ?? (b.thinking === 'persistent' ? 10000 : 12)});
          delete b.thinking;
        }
        if (b.sandbox?.scope === 'full' && config.sandbox.scope !== 'full' &&
            (b.mode !== 'sandbox' || b.confirmFull !== true)) throw Error('Подтверди риск полного доступа');
        if (b.mode && b.mode !== 'sandbox' && (b.sandbox || config.sandbox).scope === 'full')
          b.sandbox = {...(b.sandbox || config.sandbox),scope:'computer',internet:false};
        if ((b.mode || config.mode) === 'sandbox') {
          Sandbox.workspace(b.cwd ?? config.cwd,b.sandbox || config.sandbox,DATA);
        }
        if ('cwd' in b && (!b.cwd || !fs.statSync(b.cwd).isDirectory())) throw Error('Выбери рабочую папку');
        if ('toolPreset' in b && !['auto','chat','code','desktop','custom'].includes(b.toolPreset)) throw new Error('Неизвестный пресет');
        if ('turboTools' in b && ![true, false, 'auto'].includes(b.turboTools)) throw new Error('Неизвестный формат инструментов');
        for (const [k,min,max] of [['maxTokens',0,1048576],['maxSteps',1,200],['temperature',0,2],['shotWidth',320,1920]]) {
          if (k in b && (!Number.isFinite(b[k]) || b[k] < min || b[k] > max || (k !== 'temperature' && !Number.isInteger(b[k]))))
            throw new Error(`${k} от ${min} до ${max}`);
        }
        if ('baseUrl' in b && !/^https?:$/.test(new URL(b.baseUrl).protocol)) throw new Error('Укажи адрес сервера HTTP(S)');
        if ('apiKey' in b) b.apiKey = String(b.apiKey ?? '').trim();
        if (!agent.busy) agent.cancelScheduledWarmup();
        if (('baseUrl' in b && b.baseUrl !== config.baseUrl) || ('apiKey' in b && b.apiKey !== config.apiKey)) {
          if (refreshing) await refreshing;
          if (agent.busy) throw Error('Агент занят');
          agent.lm.reset();
          agent.models = [];
          agent.ctxCache = Object.create(null);
        }
        for (const k of ALLOWED) if (k in b) config[k] = k === 'tools' ? Object.assign({}, config.tools, b.tools) : k === 'thinking' ? normThink(b[k]) : b[k];
        if ('thinking' in b && !('model' in b)) {
          const eff = agent.supportedEfforts();
          if (eff && eff.length === 0 && config.thinking !== 'off') {
            config.thinking = 'off';
            throw new Error('Эта модель не поддерживает размышления');
          }
          if (eff && eff.length > 0 && !eff.includes(config.thinking)) {
            agent.snapThinkingToModel();
            throw new Error('Модель поддерживает только уровни: ' + eff.join(', '));
          }
        } else if ('model' in b) {
          agent.snapThinkingToModel();
        }
        if ('prefillProfile' in b && !('shotWidth' in b) && PREFILL_PROFILES[config.prefillProfile]) {
          config.shotWidth = PREFILL_PROFILES[config.prefillProfile].shotWidth;
        }
        if ('cwd' in b) setCwd(b.cwd);
        saveConfig();
        broadcast('config', { config, overhead: agent.overhead(), ctx: agent.ctxCache[config.model] || null });
        if (config.warmup && ('model' in b || 'tools' in b || 'toolPreset' in b || 'turboTools' in b || 'thinking' in b || 'warmup' in b)) {
          agent.schedulePostTurnWarmup();
        }
        if ('baseUrl' in b || 'apiKey' in b) refreshModels();
        return send(res, 200, { ok: true });
      }
      case '/api/warmup': return send(res, 200, { ok: await agent.warmup(true, true) });
      case '/api/bench': return send(res, 200, { rows: await agent.benchmark() });
      case '/api/send':
        if (agent.busy) return send(res, 409, { error: 'Агент занят' });
        if (refreshing && !agent.models.length && !/^\/search\s/i.test(b.text)) await refreshing;
        if (agent.busy) return send(res, 409, { error: 'Агент занят' });
        agent.send(String(b.text || ''), Array.isArray(b.images) ? b.images : [], b.files);
        return send(res, 200, { ok: true });
      case '/api/stop': agent.stop(); return send(res, 200, { ok: true });
      case '/api/approve': agent.approve(b.id, b.decision); return send(res, 200, { ok: true });
      case '/api/new': agent.clear(); broadcast('session', state().session); return send(res, 200, { ok: true });
      case '/api/compact': agent.compactNow(); return send(res, 200, { ok: true });
      case '/api/sessions': return send(res, 200, { sessions: agent.list(), current: agent.session.id });
      case '/api/load': agent.save(); agent.load(b.id); broadcast('session', state().session); return send(res, 200, { ok: true });
      case '/api/delete': agent.remove(b.id); broadcast('session', state().session); return send(res, 200, { sessions: agent.list() });
      case '/api/pick-folder': {
        const dir = String(b.path || config.cwd).trim();
        if (!path.isAbsolute(dir) || /^[\\/]{2}/.test(dir)) throw Error('Введи полный локальный путь');
        const cwd = path.resolve(dir);
        const entries = await fs.promises.readdir(cwd,{withFileTypes:true});
        const folders = entries.filter(d=>d.isDirectory() && !d.isSymbolicLink())
          .map(d=>({name:d.name,path:path.join(cwd,d.name)})).sort((a,b)=>a.name.localeCompare(b.name,'ru'));
        return send(res,200,{cwd,parent:path.dirname(cwd),folders});
      }
      case '/api/artifact/save': {
        const a = agent.session.artifacts[b.id];
        if (!a) throw new Error('Артефакт не найден');
        let dest = path.join(agent.cwd(), a.file), i = 1;
        while (fs.existsSync(dest)) dest = path.join(agent.cwd(), a.file.replace(/(\.\w+)$/, `-${i++}$1`));
        fs.copyFileSync(path.join(ARTS, agent.session.id, a.file), dest);
        return send(res, 200, { path: dest });
      }
      case '/api/open': {
        let target = b.path;
        if (b.artifact) { const a = agent.session.artifacts[b.artifact]; if (a) target = path.join(ARTS, agent.session.id, a.file); }
        if (b.cwd) target = agent.cwd();
        if (!target) throw new Error('Нечего открывать');
        spawn('explorer.exe', [target], { detached: true, stdio: 'ignore' }).unref();
        return send(res, 200, { ok: true });
      }
      default: return send(res, 404, { error: 'unknown endpoint' });
    }
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
}

// ───────────── window & lifecycle
function browserPath() {
  const cands = [
    path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env.ProgramFiles || '', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env.ProgramFiles || '', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
  ];
  return cands.find(f => f && fs.existsSync(f));
}
function openWindow(p, t) {
  const url = `http://127.0.0.1:${p}/?t=${t}`;
  const exe = browserPath();
  if (!exe) { spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref(); return; }
  spawn(exe, [`--app=${url}`, `--user-data-dir=${path.join(DATA, 'window')}`, '--window-size=1280,860', '--no-first-run', '--no-default-browser-check', '--disable-features=Translate'],
    { detached: true, stdio: 'ignore' }).unref();
}
let exitTimer = null;
function scheduleExit() {
  if (!OPEN || clients.size) return;
  clearTimeout(exitTimer);
  exitTimer = setTimeout(() => {
    if (clients.size) return;
    if (agent.busy) return scheduleExit();
    agent.save(); agent.computer.stop(); stopShell();
    try { fs.unlinkSync(RUN); } catch (e) { /* ignore */ }
    process.exit(0);
  }, 25000);
}

async function existing() {
  try {
    const run = JSON.parse(fs.readFileSync(RUN, 'utf8'));
    const r = await fetch(`http://127.0.0.1:${run.port}/api/state`, { headers: { 'x-token': run.token }, signal: AbortSignal.timeout(1500) });
    if (r.ok) return run;
  } catch (e) { /* none */ }
  return null;
}

(async () => {
  const run = await existing();
  if (run) { if (OPEN) openWindow(run.port, run.token); console.log(`already running on ${run.port}`); return; }
  const server = http.createServer((req, res) => handle(req, res).catch(e => send(res, 500, { error: e.message })));
  const listen = p => new Promise((ok, fail) => { server.once('error', fail); server.listen(p, '127.0.0.1', () => ok(server.address().port)); });
  try { port = await listen(PREFERRED_PORT); } catch (e) { port = await listen(0); }
  fs.writeFileSync(RUN, JSON.stringify({ port, token, pid: process.pid }));
  console.log(`LM Agent → http://127.0.0.1:${port}/?t=${token}`);
  refreshModels().then(() => { if (agent.modelInfo().loaded) agent.schedulePostTurnWarmup(); });
  setInterval(() => { if (!agent.busy) refreshModels(); }, 30000);
  if (OPEN) { openWindow(port, token); scheduleExit(); }
})();
process.on('uncaughtException', e => console.error('uncaught', e));
process.on('unhandledRejection', e => console.error('unhandled', e));
