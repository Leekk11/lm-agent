'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Agent, DATA, ARTS } = require('./agent');

const PUBLIC = path.join(__dirname, '..', 'public');
const CONFIG = path.join(DATA, 'config.json');
const RUN = path.join(DATA, 'run.json');
const OPEN = process.argv.includes('--open');
const PREFERRED_PORT = 7860;
fs.mkdirSync(DATA, { recursive: true });

const DEFAULTS = {
  baseUrl: 'http://127.0.0.1:1234', model: '', cwd: os.homedir(), mode: 'ask',
  tools: { shell: true, files: true, artifact: true, web: true, computer: false, subagent: true },
  toolPreset: 'auto', turboTools: true, thinking: 'off', maxTokens: 8192, temperature: 0.3, maxSteps: 40, shotWidth: 768,
  forgetSteps: true, prefillProfile: 'fast', warmup: true, recent: []
};
const THINK_LEVELS = new Set(['off', 'on', 'low', 'medium', 'high', 'xhigh', 'max']);
const normThink = v => (v === true || v === 'вкл') ? 'on' : (!v || v === 'none' || v === 'выкл') ? 'off' : (THINK_LEVELS.has(String(v).toLowerCase()) ? String(v).toLowerCase() : 'off');
let config = Object.assign({}, DEFAULTS);
try { const saved = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); config = Object.assign(config, saved, { tools: Object.assign({}, DEFAULTS.tools, saved.tools), thinking: normThink(saved.thinking) }); } catch (e) { /* first run */ }
const saveConfig = () => fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2));

// ───────────── events
const clients = new Set();
function broadcast(type, data) {
  const chunk = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(chunk);
}
const agent = new Agent(config, broadcast);

function state() {
  const s = agent.session;
  return {
    config, models: agent.models, overhead: agent.overhead(), busy: agent.busy,
    session: { id: s.id, title: s.title, ui: s.ui, artifacts: s.artifacts, stats: s.stats },
    ctx: agent.ctxCache[config.model] || null, home: os.homedir()
  };
}
async function refreshModels() {
  try {
    agent.models = await agent.lm.models();
    for (const m of agent.models) if (m.ctx) agent.ctxCache[m.id] = m.ctx;
    if (!config.model || !agent.models.some(m => m.id === config.model)) {
      const pick = agent.models.find(m => m.loaded) || agent.models[0];
      if (pick) { config.model = pick.id; saveConfig(); }
    }
    broadcast('models', { models: agent.models, model: config.model, ctx: agent.ctxCache[config.model] || null, online: true });
  } catch (e) {
    broadcast('models', { models: agent.models, model: config.model, online: false, error: e.message });
  }
  return agent.models;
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
function ps(script) {
  return new Promise(resolve => {
    const p = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8;' + script], { windowsHide: true });
    let out = '';
    p.stdout.on('data', d => { out += d.toString('utf8'); });
    p.on('exit', () => resolve(out.trim()));
    p.on('error', () => resolve(''));
  });
}
const psq = s => "'" + String(s).replace(/'/g, "''") + "'";
function setCwd(dir) {
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error('Папка не найдена: ' + dir);
  config.cwd = path.resolve(dir);
  config.recent = [config.cwd].concat((config.recent || []).filter(d => d !== config.cwd)).slice(0, 8);
  saveConfig();
  broadcast('config', { config, overhead: agent.overhead() });
}

const ALLOWED = ['baseUrl', 'model', 'mode', 'tools', 'toolPreset', 'turboTools', 'thinking', 'maxTokens', 'temperature', 'maxSteps', 'shotWidth', 'forgetSteps', 'prefillProfile', 'warmup'];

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
    switch (p) {
      case '/api/state': return send(res, 200, state());
      case '/api/models': return send(res, 200, { models: await refreshModels(), model: config.model });
      case '/api/config': {
        for (const k of ALLOWED) if (k in b) config[k] = k === 'tools' ? Object.assign({}, config.tools, b.tools) : k === 'thinking' ? normThink(b[k]) : b[k];
        if ('cwd' in b) setCwd(b.cwd);
        saveConfig();
        broadcast('config', { config, overhead: agent.overhead(), ctx: agent.ctxCache[config.model] || null });
        if (config.warmup && ('model' in b || 'tools' in b || 'thinking' in b || 'warmup' in b)) agent.warmup().catch(() => {});
        return send(res, 200, { ok: true });
      }
      case '/api/warmup': return send(res, 200, { ok: await agent.warmup() });
      case '/api/bench': return send(res, 200, { rows: await agent.benchmark() });
      case '/api/send':
        if (agent.busy) return send(res, 409, { error: 'Агент занят' });
        agent.send(String(b.text || ''), b.images, b.files);
        return send(res, 200, { ok: true });
      case '/api/stop': agent.stop(); return send(res, 200, { ok: true });
      case '/api/approve': agent.approve(b.id, b.decision); return send(res, 200, { ok: true });
      case '/api/new': agent.clear(); broadcast('session', state().session); return send(res, 200, { ok: true });
      case '/api/compact': agent.compactNow(); return send(res, 200, { ok: true });
      case '/api/sessions': return send(res, 200, { sessions: agent.list(), current: agent.session.id });
      case '/api/load': agent.save(); agent.load(b.id); broadcast('session', state().session); return send(res, 200, { ok: true });
      case '/api/delete': agent.remove(b.id); broadcast('session', state().session); return send(res, 200, { sessions: agent.list() });
      case '/api/pick-folder': {
        const dir = await ps(`Add-Type -AssemblyName System.Windows.Forms;$f=New-Object System.Windows.Forms.FolderBrowserDialog;$f.SelectedPath=${psq(config.cwd)};$f.ShowNewFolderButton=$true;$o=New-Object System.Windows.Forms.Form;$o.TopMost=$true;if($f.ShowDialog($o) -eq 'OK'){$f.SelectedPath}`);
        if (dir) setCwd(dir);
        return send(res, 200, { cwd: config.cwd });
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
    agent.save(); agent.computer.stop();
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
  refreshModels();
  setInterval(() => { if (!agent.busy) refreshModels(); }, 30000);
  if (OPEN) { openWindow(port, token); scheduleExit(); }
})();
process.on('uncaughtException', e => console.error('uncaught', e));
process.on('unhandledRejection', e => console.error('unhandled', e));
