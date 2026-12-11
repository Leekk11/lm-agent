'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const T = require('./tools');
const { LMStudio } = require('./lmstudio');

const DATA = path.join(__dirname, '..', 'data');
const SESS = path.join(DATA, 'sessions');
const ARTS = path.join(DATA, 'artifacts');
const EXT = { html: 'html', markdown: 'md', svg: 'svg', code: 'txt' };
const LANG_EXT = { javascript: 'js', js: 'js', typescript: 'ts', ts: 'ts', python: 'py', py: 'py', csharp: 'cs', 'c#': 'cs', cpp: 'cpp', c: 'c', rust: 'rs', go: 'go', java: 'java', json: 'json', css: 'css', bash: 'sh', powershell: 'ps1', sql: 'sql', yaml: 'yml', html: 'html' };
const est = s => Math.ceil((typeof s === 'string' ? s : JSON.stringify(s)).length / 3.6);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const one = (s, n = 90) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const TOOL_ORDER = ['shell', 'files', 'artifact', 'web', 'computer', 'subagent'];
const TURBO_SPEC = {
  shell: 'sh(cmd,timeout,bg)',
  files: 'read(path,from,to),write(path,content),edit(path,old,new)',
  artifact: 'artifact(id,title,type:html|markdown|svg|code,lang,content)',
  web: 'web_search(q),fetch(url,start)',
  computer: 'computer(action:screenshot|click|double_click|right_click|middle_click|mouse_down|mouse_up|move|drag|path|scroll|type|key|key_down|key_up|wait|batch|cursors,cursor,button,x,y,x2,y2,text,keys,dy,ms,count,rx,ry,rw,rh,points,steps,op,items)',
  subagent: 'subagent(task,role,tools,max_steps)'
};
const SHOT_PLACEHOLDER = '[Screenshot removed from history to save context]';
const PREFILL_PROFILES = {
  fast:     { readLines: 90,  readChars: 5000,  shChars: 3000, fetchChars: 3500, shotWidth: 768,  shotQuality: 58 },
  balanced: { readLines: 180, readChars: 12000, shChars: 6000, fetchChars: 5500, shotWidth: 1024, shotQuality: 65 },
  deep:     { readLines: 350, readChars: 24000, shChars: 10000, fetchChars: 9000, shotWidth: 1280, shotQuality: 75 }
};
const THINK_HINT = {
  low: 'Think briefly in <think>, give a concise answer.',
  medium: 'Think step by step in <think> before answering.',
  high: 'Think thoroughly in <think>: analyze alternatives, edge cases, and details.',
  xhigh: 'Think very deeply in <think>: decompose every part, verify assumptions and edge cases thoroughly.',
  max: 'Think exhaustively in <think> from all angles, test counterexamples, and verify every detail before answering.'
};
function stripThink(s) {
  return String(s == null ? '' : s)
    .replace(/<(think|reasoning)>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(think|reasoning)>[\s\S]*$/gi, '')
    .replace(/^\s+/, '');
}

class Agent {
  constructor(config, emit) {
    this.config = config;           // live object, persisted by server
    this.emitRaw = emit;
    this.lm = new LMStudio(() => this.config.baseUrl);
    this.computer = new T.Computer();
    this.models = [];
    this.ctxCache = {};
    this.pending = new Map();
    this.busy = false;
    fs.mkdirSync(SESS, { recursive: true });
    fs.mkdirSync(ARTS, { recursive: true });
    this.session = this.newSession();
  }
  emit(type, data) { this.emitRaw(type, data || {}); }

  // ───────────── sessions
  newSession() {
    return { id: uid(), title: '', created: Date.now(), updated: Date.now(), messages: [], ui: [], artifacts: {}, allow: [], stats: { prompt: 0, completion: 0, last: 0 } };
  }
  save() {
    const s = this.session;
    if (!s.messages.length) return;
    s.updated = Date.now();
    fs.writeFileSync(path.join(SESS, s.id + '.json'), JSON.stringify(s));
  }
  list() {
    return fs.readdirSync(SESS).filter(f => f.endsWith('.json')).map(f => {
      try { const j = JSON.parse(fs.readFileSync(path.join(SESS, f), 'utf8')); return { id: j.id, title: j.title || 'Без названия', updated: j.updated, n: j.ui.filter(u => u.t === 'user').length }; }
      catch (e) { return null; }
    }).filter(Boolean).sort((a, b) => b.updated - a.updated).slice(0, 60);
  }
  load(id) {
    if (this.busy) throw new Error('Агент занят');
    const file = path.join(SESS, String(id).replace(/[^\w-]/g, '') + '.json');
    this.session = JSON.parse(fs.readFileSync(file, 'utf8'));
    return this.session;
  }
  remove(id) {
    const clean = String(id).replace(/[^\w-]/g, '');
    try { fs.unlinkSync(path.join(SESS, clean + '.json')); } catch (e) { /* ignore */ }
    try { fs.rmSync(path.join(ARTS, clean), { recursive: true, force: true }); } catch (e) { /* ignore */ }
    if (this.session.id === clean) this.session = this.newSession();
  }
  clear() { if (this.busy) throw new Error('Агент занят'); this.save(); this.session = this.newSession(); }
  push(item, emit = true) { this.session.ui.push(item); if (emit) this.emit('item', item); }

  // ───────────── prompt & smart tool presets
  cwd() { const c = this.config.cwd; return c && fs.existsSync(c) ? c : os.homedir(); }
  activeGroupKeys(override) {
    if (override) return override;
    const g = this.config.tools || {};
    const p = this.config.toolPreset || 'auto';
    if (p === 'chat') return [];
    if (p === 'code') return ['shell', 'files', 'artifact'].filter(k => g[k]);
    if (p === 'desktop') return ['computer', 'shell'].filter(k => g[k]);
    return TOOL_ORDER.filter(k => g[k] && T.GROUPS[k]);
  }
  detectTurnGroups(text, images, files) {
    const g = this.config.tools || {};
    const p = this.config.toolPreset || 'auto';
    if (p !== 'auto') return this.activeGroupKeys();
    if (this.session.messages.length > 0 && this.session.lastGroups && this.session.lastGroups.length) return this.session.lastGroups;
    const t = String(text || '').toLowerCase();
    const hasFile = (files && files.length > 0) || /[\\/.][a-z0-9]{1,5}\b|файл|папк|код|скрипт|проект|ошибк|баг|проверь|напиши|создай|измени|удали|сделай|запусти|команд|терминал|сервер|npm|node|python|git|file|code|fix|run|build|test/i.test(t);
    const hasWeb = /https?:\/\/|найди|поиск|погугл|сайт|ссылк|интернет|документац|search|web|url|fetch/i.test(t);
    const hasArt = /страниц|сайт|игр|приложен|дашборд|график|схем|диаграмм|html|svg|артефакт|визуал|artifact|app|page|chart/i.test(t);
    const hasDesk = (images && images.length > 0) || /экран|скрин|мыш|курсор|клик|нажми|блендер|blender|окн|открой|desktop|screen|click|mouse|window/i.test(t);
    const need = new Set();
    if (hasFile) { if (g.files) need.add('files'); if (g.shell) need.add('shell'); }
    if (hasArt && g.artifact) { need.add('artifact'); if (g.files) need.add('files'); }
    if (hasWeb && g.web) need.add('web');
    if (hasDesk && g.computer) { need.add('computer'); if (g.shell) need.add('shell'); }
    if (!need.size) return []; // pure chat -> 0 tool tokens!
    if (need.size >= 2 && g.subagent && /сложн|исслед|найди все|разбери|subagent|подробн/i.test(t)) need.add('subagent');
    return TOOL_ORDER.filter(k => need.has(k));
  }
  tools(groupKeys) {
    if (this.config.turboTools !== false) return [];
    return this.activeGroupKeys(groupKeys).flatMap(k => T.GROUPS[k] || []);
  }
  system(groupKeys, forceNative) {
    const keys = this.activeGroupKeys(groupKeys);
    const th = String(this.config.thinking || '').toLowerCase();
    const thinkingOn = th && th !== 'off' && th !== 'none';
    if (!keys.length) {
      const chatSys = { agent: 'LM Agent', rule: thinkingOn ? 'reply_user_lang' : 'brief_reply_user_lang' };
      if (THINK_HINT[th]) chatSys.think = THINK_HINT[th];
      return JSON.stringify(chatSys);
    }
    const turbo = !forceNative && this.config.turboTools !== false;
    const set = new Set(keys);
    const sys = {
      agent: 'LM Agent',
      os: 'Win',
      cwd: this.cwd(),
      rules: thinkingOn ? ['use_tools', 'read_before_edit', 'verify', 'reply_user_lang'] : ['brief', 'use_tools', 'read_before_edit', 'verify', 'reply_user_lang']
    };
    if (turbo) {
      sys.call = '<tc>{"n":"fn","a":{...}}</tc>';
      sys.fns = keys.map(k => TURBO_SPEC[k]).filter(Boolean).join(';');
    }
    if (set.has('artifact')) sys.artifact = 'for_pages_apps_docs';
    if (set.has('computer')) sys.desktop = 'screenshot(count,rx,ry,rw,rh);cursors(spawn);path;batch';
    if (set.has('subagent')) sys.subagent = 'for_noisy_subtasks';
    if (THINK_HINT[th]) sys.think = THINK_HINT[th];
    for (const name of ['LMAGENT.md', 'AGENTS.md']) {
      const f = path.join(this.cwd(), name);
      if (fs.existsSync(f)) { try { sys.notes = T.clip(fs.readFileSync(f, 'utf8'), 2000); } catch (e) { /* ignore */ } break; }
    }
    return JSON.stringify(sys);
  }
  overhead() {
    const groups = {};
    const turbo = this.config.turboTools !== false;
    for (const k of Object.keys(T.GROUPS)) groups[k] = turbo ? est(TURBO_SPEC[k] || '') : est(T.GROUPS[k]);
    const p = this.config.toolPreset || 'auto';
    const previewKeys = p === 'auto' ? [] : this.activeGroupKeys();
    const allKeys = TOOL_ORDER.filter(k => (this.config.tools || {})[k]);
    return {
      system: est(this.system(previewKeys)),
      tools: est(this.tools(previewKeys)),
      fullTools: turbo ? est(this.system(allKeys)) : est(this.system(allKeys, true)) + est(allKeys.flatMap(k => T.GROUPS[k] || [])),
      groups
    };
  }
  modelInfo() { return this.models.find(m => m.id === this.config.model) || {}; }

  profile() { return PREFILL_PROFILES[this.config.prefillProfile] || PREFILL_PROFILES.fast; }
  effortForBody() {
    const th = this.config.thinking;
    if (!th || th === 'off' || th === 'none') return 'off';
    if (th === true || th === 'on') return 'on';
    // Binary-only reasoning models (like Qwen) support 'off' and 'on' explicitly
    if (/qwen/i.test(this.config.model || '') || this.lm.effortCap[this.config.model] === 'binary') return 'on';
    return String(th);
  }
  async warmup() {
    if (this.busy || !this.config.model || !this.config.warmup) return false;
    const keys = this.activeGroupKeys();
    const b = { model: this.config.model, messages: [{ role: 'system', content: this.system(keys) }], temperature: Number(this.config.temperature), tools: this.tools(keys) };
    const eff = this.effortForBody();
    if (eff) b.reasoning_effort = eff;
    return this.lm.warmup(b);
  }

  // ───────────── turn
  async send(text, images, files) {
    if (this.busy) throw new Error('Агент занят');
    images = (images || []).filter(u => /^data:image\//.test(u)).slice(0, 4);
    files = (Array.isArray(files) ? files : []).filter(f => f && typeof f.name === 'string' && typeof f.text === 'string').slice(0, 8)
      .map(f => ({ name: path.basename(f.name).slice(0, 120), text: T.clip(f.text, 60000), size: Number(f.size) || f.text.length }));
    const s = this.session;
    this.busy = true;
    const ac = this.ac = new AbortController();
    this.partial = '';
    this.emit('busy', { busy: true });
    const from = s.messages.length;
    const actions = [];
    let completed = false;
    try {
      if (!this.config.model) throw new Error('Модель не выбрана — выбери её сверху или командой /model.');
      const ctx = this.ctxCache[this.config.model];
      if (ctx && s.stats.last > ctx * 0.8 && s.messages.length > 4) await this.compact(true);
      let fullText = text || '';
      if (files.length) {
        const block = files.map(f => `<file name="${f.name}">\n${f.text}\n</file>`).join('\n\n');
        fullText = fullText ? `${fullText}\n\n${block}` : block;
      }
      const content = images.length ? [{ type: 'text', text: fullText || 'See attached image(s).' }].concat(images.map(url => ({ type: 'image_url', image_url: { url } }))) : fullText;
      const turnGroups = this.detectTurnGroups(text, images, files);
      s.lastGroups = turnGroups;
      s.messages.push({ role: 'user', content });
      if (!s.title) s.title = one(text || (files[0] ? files[0].name : 'Изображение'), 60);
      this.push({ t: 'user', text, images: images.length, files: files.map(f => ({ name: f.name, size: f.size })) }, false);
      await this.loop(ac.signal, actions, turnGroups);
      completed = !ac.signal.aborted;
    } catch (e) {
      if (ac.signal.aborted) this.push({ t: 'note', text: 'Прервано пользователем' });
      else this.push({ t: 'error', text: e.message });
    } finally {
      this.repair(from);
      if (completed && this.config.forgetSteps !== false) this.collapseTurn(from, actions, text, files);
      for (const p of this.pending.values()) p('no');
      this.pending.clear();
      this.busy = false;
      this.save();
      this.emit('busy', { busy: false, session: this.summary() });
    }
  }

  stop() { if (this.ac) this.ac.abort(); for (const p of this.pending.values()) p('no'); this.pending.clear(); }

  summary() {
    const s = this.session;
    return { id: s.id, title: s.title, stats: s.stats, ctx: this.ctxCache[this.config.model] || null };
  }

  body(prefix) {
    const clean = m => {
      const o = { role: m.role };
      if ('content' in m) o.content = m.content;
      if (m.tool_calls) o.tool_calls = m.tool_calls;
      if (m.tool_call_id) o.tool_call_id = m.tool_call_id;
      return o;
    };
    const c = this.config;
    const sys = prefix ? prefix.system : this.system();
    const tools = prefix ? prefix.tools : this.tools();
    const b = {
      model: c.model,
      messages: [{ role: 'system', content: sys }].concat(this.session.messages.map(clean)),
      temperature: Number(c.temperature)
    };
    if (Number(c.maxTokens) > 0) b.max_tokens = Number(c.maxTokens);
    const eff = this.effortForBody();
    if (eff) b.reasoning_effort = eff;
    if (tools && tools.length) b.tools = tools;
    return b;
  }

  async loop(signal, actions, turnGroups) {
    const s = this.session;
    const maxSteps = Number(this.config.maxSteps) || 40;
    const turbo = this.config.turboTools !== false;
    // Pin system prompt & tool schemas once per turn so the KV-cache prefix stays byte-identical across steps.
    const prefix = { system: this.system(turnGroups), tools: this.tools(turnGroups) };
    let shrunk = false, lastErrSig = '', repeatErr = 0;
    for (let step = 1; step <= maxSteps; step++) {
      this.trimShots(1);
      const body = this.body(prefix);
      const promptEst = est(body.messages) + est(prefix.tools);
      this.emit('step', { step, promptEst });
      this.partial = '';
      let r;
      try {
        r = await this.lm.chat(body, {
          text: d => { this.partial += d; this.emit('text', { d }); },
          reasoning: d => this.emit('think', { d }),
          tool: (i, name, n) => this.emit('toolgen', { i, name, n })
        }, signal);
      } catch (e) {
        if (e.context && !shrunk) { shrunk = true; if (this.shrink()) { step--; this.push({ t: 'note', text: 'Контекст переполнен — история ужата, повторяю' }); continue; } }
        throw e;
      }
      // stats
      const u = r.usage || {};
      const completion = u.completion_tokens || Math.round(r.chars / 3.6);
      const prompt = u.prompt_tokens || promptEst;
      const secs = Math.max(0.05, (r.tEnd - (r.tFirst || r.t0)) / 1000);
      const ttft = (r.tFirst || r.tEnd) - r.t0;
      const ppTps = prompt / Math.max(0.05, ttft / 1000);
      s.stats.prompt += prompt; s.stats.completion += completion; s.stats.last = prompt + completion;
      if (!this.ctxCache[this.config.model]) this.ctxCache[this.config.model] = await this.lm.contextLength(this.config.model);
      this.emit('usage', { prompt, completion, tps: completion / secs, ttft, ppTps, ctx: this.ctxCache[this.config.model], last: s.stats.last, total: s.stats.prompt + s.stats.completion });

      const cleanContent = stripThink(r.content);
      if (r.reasoning.trim()) this.push({ t: 'think', text: r.reasoning.slice(-4000) }, false);
      if (cleanContent.trim()) this.push({ t: 'text', text: cleanContent }, false);
      const msg = { role: 'assistant', content: cleanContent };
      if (r.calls.length) {
        if (turbo) {
          const tcText = r.calls.map(c => `<tc>{"n":${JSON.stringify(c.name)},"a":${c.args || '{}'}} </tc>`).join('');
          msg.content = (cleanContent ? cleanContent + '\n' : '') + tcText;
        } else {
          msg.tool_calls = r.calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } }));
        }
      }
      s.messages.push(msg);
      this.partial = '';

      if (!r.calls.length) {
        if (r.finish === 'length') this.push({ t: 'note', text: cleanContent.trim() ? 'Ответ упёрся в лимит max_tokens' : 'Модель израсходовала лимит токенов на размышления — увеличь max_tokens или выключи размышления' });
        else if (!cleanContent.trim() && !r.reasoning.trim()) this.push({ t: 'note', text: 'Модель вернула пустой ответ' });
        return;
      }
      const turboResults = [];
      for (const call of r.calls) {
        if (signal.aborted) throw new Error('aborted');
        const res = await this.runTool(call, signal, r.finish === 'length');
        if (actions && res.summary) actions.push(res.summary);
        let toolText = res.text;
        if (toolText.startsWith('Error:')) {
          const sig = call.name + ':' + (call.args || '');
          repeatErr = sig === lastErrSig ? repeatErr + 1 : 1;
          lastErrSig = sig;
          if (repeatErr >= 2) toolText += '\n[Stop repeating this exact failing call; fix the arguments or try a different approach.]';
        } else { lastErrSig = ''; repeatErr = 0; }
        if (turbo) turboResults.push(`[${call.name}]: ${toolText}`);
        else s.messages.push({ role: 'tool', tool_call_id: call.id, content: toolText });
        const imgs = res.images && res.images.length ? res.images : (res.image ? [res.image] : []);
        if (imgs.length) {
          const parts = [];
          if (turbo && turboResults.length) { parts.push({ type: 'text', text: turboResults.splice(0).join('\n') }); }
          imgs.forEach((url, idx) => {
            parts.push({ type: 'text', text: imgs.length > 1 ? `Frame ${idx + 1}/${imgs.length}:` : 'Screenshot:' });
            parts.push({ type: 'image_url', image_url: { url } });
          });
          s.messages.push({ role: 'user', _shot: true, content: parts });
        }
        if (repeatErr >= 4) { this.push({ t: 'note', text: 'Остановлено: модель 4 раза подряд повторила одну и ту же ошибку' }); return; }
      }
      if (turbo && turboResults.length) s.messages.push({ role: 'user', content: turboResults.join('\n') });
      this.save();
    }
    this.push({ t: 'note', text: `Достигнут лимит шагов (${maxSteps})` });
  }

  // ───────────── tools
  label(name, a) {
    const cwd = this.cwd();
    const p = a.path ? T.rel(cwd, T.resolve(cwd, a.path)) : '';
    switch (name) {
      case 'sh': return ['Shell', one(a.cmd, 120) + (a.bg ? ' &' : '')];
      case 'read': return ['Read', p + (a.from || a.to ? `:${a.from || 1}-${a.to || ''}` : '')];
      case 'write': return ['Write', p];
      case 'edit': return ['Update', p];
      case 'artifact': return ['Artifact', one(a.title || a.id, 60)];
      case 'web_search': return ['Search', one(a.q, 80)];
      case 'fetch': return ['Fetch', one(a.url, 80)];
      case 'computer': {
        const cur = a.cursor ? `#${a.cursor} ` : '';
        const xy = a.x != null ? ` ${a.x},${a.y}` : '';
        const extra = a.action === 'type' ? ` "${one(a.text, 40)}"`
          : a.action === 'key' ? ` ${a.keys}`
          : a.action === 'scroll' ? ` ${a.dy}`
          : a.action === 'screenshot' && a.count > 1 ? ` ×${a.count}`
          : a.action === 'batch' ? ` · ${(a.steps || []).length} шагов`
          : a.action === 'cursors' ? ` ${a.op || 'list'}` : '';
        return ['Computer', cur + (a.action || '?') + xy + extra];
      }
      case 'subagent': return ['Subagent', (a.role ? a.role + ': ' : '') + one(a.task, 80)];
      default: return [name, one(JSON.stringify(a), 80)];
    }
  }

  needsApproval(name, a) {
    const mode = this.config.mode;
    if (T.SAFE.has(name)) return false;
    if (name === 'computer' && (a.action === 'screenshot' || a.action === 'wait' || a.action === 'cursors')) return false;
    if (mode === 'auto') return false;
    if (this.session.allow.includes(name)) return false;
    if (mode === 'edits' && T.EDITS.has(name)) return false;
    return true;
  }

  ask(req) {
    return new Promise(resolve => {
      this.pending.set(req.id, resolve);
      this.emit('approve', req);
    });
  }
  approve(id, decision) {
    const p = this.pending.get(id);
    if (p) { this.pending.delete(id); p(decision); }
  }

  // Prepare a tool: validate, compute preview, return a runner.
  prepare(name, a, signal, id) {
    const cwd = this.cwd();
    const prof = this.profile();
    switch (name) {
      case 'sh':
        return { preview: { cmd: String(a.cmd || '') }, run: async () => {
          const out = await T.sh(cwd, a, signal, d => this.emit('tool_out', { id, d }), prof.shChars);
          return { text: out, out };
        } };
      case 'read': return { run: async () => {
        const file = T.resolve(cwd, a.path);
        if (fs.statSync(file).isDirectory()) {
          const list = fs.readdirSync(file, { withFileTypes: true }).slice(0, 300).map(e => e.name + (e.isDirectory() ? '/' : ''));
          return { text: list.join('\n') || '(empty)', out: `${list.length} entries` };
        }
        const lines = T.readText(file).split(/\r?\n/);
        const from = Math.max(1, Number(a.from) || 1);
        const to = Math.min(lines.length, Number(a.to) || from + prof.readLines - 1);
        const body = lines.slice(from - 1, to).map((l, i) => `${from + i}\t${l.length > 600 ? l.slice(0, 600) + '…' : l}`).join('\n');
        const more = to < lines.length ? `\n[lines ${from}-${to} of ${lines.length}]` : '';
        return { text: T.clip(body, prof.readChars) + more, out: `${to - from + 1} строк` + (more ? ` из ${lines.length}` : '') };
      } };
      case 'write': {
        const file = T.resolve(cwd, a.path);
        if (typeof a.content !== 'string') throw new Error('content required');
        const exists = fs.existsSync(file);
        const old = exists ? T.readText(file) : '';
        let content = a.content;
        if (old.includes('\r\n')) content = content.replace(/\r?\n/g, '\r\n');
        const d = T.diff(old, content);
        return { preview: { path: T.rel(cwd, file), diff: d, isNew: !exists }, run: async () => {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, content, 'utf8');
          const n = content.split('\n').length;
          return { text: `${exists ? 'Overwrote' : 'Created'} ${T.rel(cwd, file)} (${n} lines)`, out: `${exists ? 'Перезаписан' : 'Создан'}: ${n} строк`, diff: exists ? d : null };
        } };
      }
      case 'edit': {
        const file = T.resolve(cwd, a.path);
        const raw = T.readText(file);
        const crlf = raw.includes('\r\n');
        const text = raw.replace(/\r\n/g, '\n');
        const oldS = String(a.old == null ? '' : a.old).replace(/\r\n/g, '\n');
        const newS = String(a.new == null ? '' : a.new).replace(/\r\n/g, '\n');
        if (!oldS) throw new Error('old is empty; use write for new files');
        let idx = text.indexOf(oldS), len = oldS.length;
        if (idx < 0) {
          // tolerate trailing-whitespace / indentation drift on a per-line basis
          const norm = s => s.split('\n').map(l => l.trim()).join('\n');
          const lines = text.split('\n'), want = norm(oldS), n = oldS.split('\n').length;
          const hits = [];
          for (let i = 0; i + n <= lines.length; i++) if (norm(lines.slice(i, i + n).join('\n')) === want) hits.push(i);
          if (hits.length === 1) {
            idx = lines.slice(0, hits[0]).join('\n').length + (hits[0] ? 1 : 0);
            len = lines.slice(hits[0], hits[0] + n).join('\n').length;
          } else throw new Error(hits.length ? `old matches ${hits.length} places; add context` : 'old text not found; re-read the file and copy exact text');
        } else if (text.indexOf(oldS, idx + 1) >= 0) throw new Error('old matches several places; add surrounding lines');
        let next = text.slice(0, idx) + newS + text.slice(idx + len);
        const d = T.diff(text, next);
        if (crlf) next = next.replace(/\n/g, '\r\n');
        return { preview: { path: T.rel(cwd, file), diff: d }, run: async () => {
          fs.writeFileSync(file, next, 'utf8');
          return { text: `Edited ${T.rel(cwd, file)} (+${d.add} -${d.del})`, out: `+${d.add} −${d.del}`, diff: d };
        } };
      }
      case 'artifact': return { run: async () => this.artifact(a) };
      case 'web_search': return { run: async () => { const t = await T.webSearch(a, signal); return { text: t, out: `${(t.match(/\n\n/g) || []).length + 1} результатов` }; } };
      case 'fetch': return { run: async () => { const t = await T.fetchUrl(a, signal, prof.fetchChars); return { text: t, out: `${t.length} символов` }; } };
      case 'computer': {
        const act = a.action;
        const normKeys = v => {
          if (Array.isArray(v)) return v.map(String).join('+');
          if (typeof v === 'string' && v.trim().startsWith('[')) {
            try { const arr = JSON.parse(v); if (Array.isArray(arr)) return arr.map(String).join('+'); } catch (e) { /* keep string */ }
          }
          return v != null ? String(v) : undefined;
        };
        const encodeStep = st => {
          const c = { a: st.action || st.a, cursor: st.cursor, button: st.button, x: st.x, y: st.y, x2: st.x2, y2: st.y2, dy: st.dy, keys: normKeys(st.keys != null ? st.keys : st.key), ms: st.ms, points: st.points, step_ms: st.step_ms, hold: st.hold };
          if (c.a === 'type') c.t64 = Buffer.from(String(st.text || ''), 'utf8').toString('base64');
          return c;
        };
        const previewCmd = act === 'batch'
          ? (a.steps || []).slice(0, 20).map((st, idx) => `${idx + 1}. ${st.cursor ? '#' + st.cursor + ' ' : ''}${st.action || st.a}${st.x != null ? ' ' + st.x + ',' + st.y : ''}${st.text ? ' "' + one(st.text, 30) + '"' : ''}${st.keys ? ' ' + st.keys : ''}`).join('\n') + ((a.steps || []).length > 20 ? `\n… +${a.steps.length - 20} шагов` : '')
          : this.label(name, a)[1];
        return { preview: { cmd: previewCmd }, run: async () => {
          if (act === 'screenshot') {
            if (this.modelInfo().vision === false) return { text: 'Current model has no vision; screenshots unavailable.', out: 'модель без зрения' };
            const w = Number(this.config.shotWidth) || prof.shotWidth;
            const reg = a.region && typeof a.region === 'object' ? a.region : {};
            const cmd = { a: 'screenshot', w, q: prof.shotQuality, count: Math.min(5, Math.max(1, Number(a.count) || 1)), interval_ms: Number(a.interval_ms) || 500, rx: a.rx != null ? a.rx : reg.x, ry: a.ry != null ? a.ry : reg.y, rw: a.rw != null ? a.rw : reg.w, rh: a.rh != null ? a.rh : reg.h };
            const r = await this.computer.call(cmd, 45000);
            if (!r.ok) throw new Error(r.error);
            const raw = Array.isArray(r.imgs) && r.imgs.length ? r.imgs : [r.img];
            const sizes = [], urls = [];
            for (const item of raw) {
              const [size, b64] = String(item).split(':');
              sizes.push(size);
              urls.push('data:image/jpeg;base64,' + b64);
            }
            return { text: `${urls.length > 1 ? urls.length + ' screenshots' : 'Screenshot'} (${sizes[0]}), cursors: ${r.cursors || r.cursor}.`, out: `${sizes[0]}${urls.length > 1 ? ' ×' + urls.length : ''}`, image: urls[0], images: urls };
          }
          if (act === 'batch') {
            const steps = (Array.isArray(a.steps) ? a.steps : []).slice(0, 500).map(encodeStep);
            if (!steps.length) throw new Error('steps array required');
            const r = await this.computer.call({ a: 'batch', steps }, 120000);
            if (!r.ok) throw new Error(r.error);
            return { text: `Batch ok (${steps.length} steps). Cursors: ${r.cursors || r.cursor}.`, out: `${steps.length} шагов ок` };
          }
          if (act === 'cursors') {
            const r = await this.computer.call({ a: 'cursors', op: a.op || 'list', cursor: a.cursor, x: a.x, y: a.y, count: a.count, items: a.items, enabled: a.enabled });
            if (!r.ok) throw new Error(r.error);
            return { text: `Cursors: ${r.cursors || r.cursor}`, out: r.cursors || r.cursor };
          }
          const r = await this.computer.call(encodeStep(a), 60000);
          if (!r.ok) throw new Error(r.error);
          return { text: `ok, cursors: ${r.cursors || r.cursor}`, out: a.cursor ? `#${a.cursor} ок` : 'ок' };
        } };
      }
      case 'subagent': return { run: async () => this.runSubagent(a, signal, id) };
      default: throw new Error(`unknown tool ${name}`);
    }
  }

  async runTool(call, signal, truncated) {
    let a = {};
    const item = { t: 'tool', id: call.id, name: call.name };
    try { a = call.args && call.args.trim() ? JSON.parse(call.args) : {}; }
    catch (e) {
      item.label = [call.name, '…']; item.ok = false;
      item.out = truncated ? 'аргументы обрезаны лимитом max_tokens' : 'невалидный JSON аргументов';
      this.emit('tool', item); this.emit('tool_end', item); this.push(item, false);
      return { text: truncated ? 'Error: arguments cut off by max_tokens. Split the work into smaller calls.' : 'Error: arguments are not valid JSON.' };
    }
    item.label = this.label(call.name, a);
    this.emit('tool', item);
    let res;
    try {
      const prep = this.prepare(call.name, a, signal, call.id);
      if (this.needsApproval(call.name, a)) {
        const decision = await this.ask(Object.assign({ id: call.id, name: call.name, label: item.label }, prep.preview || {}));
        if (decision === 'always' && !this.session.allow.includes(call.name)) this.session.allow.push(call.name);
        if (decision !== 'yes' && decision !== 'always') {
          item.ok = false; item.out = 'Отклонено пользователем';
          this.emit('tool_end', item); this.push(item, false);
          return { text: 'User declined this action. Stop and ask how to proceed.' };
        }
      }
      res = await prep.run();
      item.ok = true;
    } catch (e) {
      if (signal.aborted) throw e;
      res = { text: 'Error: ' + e.message, out: e.message };
      item.ok = false;
    }
    item.out = T.clip(String(res.out == null ? '' : res.out), 6000);
    if (res.diff) item.diff = res.diff;
    if (res.artifact) item.artifact = res.artifact;
    const extra = res.images && res.images.length > 1 ? { images: res.images } : (res.image ? { image: res.image } : {});
    this.emit('tool_end', Object.assign({}, item, extra));
    this.push(item, false);
    res.summary = `${item.label[0]}(${one(item.label[1], 50)}) → ${item.ok ? one(item.out, 60) : 'ERR'}`;
    return res;
  }

  async runSubagent(a, signal, parentId) {
    const task = String(a.task || '').trim();
    if (!task) throw new Error('task required');
    const role = a.role ? ` (${one(a.role, 40)})` : '';
    const maxSteps = Math.min(12, Math.max(1, Number(a.max_steps) || 8));
    const allowed = new Set(['files', 'shell', 'web', 'computer']);
    const want = Array.isArray(a.tools) && a.tools.length ? a.tools.filter(k => allowed.has(k) && this.config.tools[k]) : ['files', 'shell', 'web'].filter(k => this.config.tools[k]);
    const tools = TOOL_ORDER.filter(k => want.includes(k)).flatMap(k => T.GROUPS[k]);
    const sysObj = { subagent: a.role ? one(a.role, 40) : 'worker', os: 'Win', cwd: this.cwd(), rule: 'concise_factual_report_with_paths' };
    const sys = JSON.stringify(sysObj);
    const msgs = [{ role: 'user', content: task }];
    const logLine = s => this.emit('tool_out', { id: parentId, d: s + '\n' });
    let lastText = '';
    for (let step = 1; step <= maxSteps; step++) {
      if (signal.aborted) throw new Error('aborted');
      logLine(`[шаг ${step}/${maxSteps}] думаю…`);
      const body = {
        model: this.config.model,
        messages: [{ role: 'system', content: sys }].concat(msgs),
        temperature: Number(this.config.temperature),
        max_tokens: Math.min(Number(this.config.maxTokens) || 4096, 4096),
        reasoning_effort: 'none'
      };
      if (tools.length) body.tools = tools;
      const r = await this.lm.chat(body, {}, signal);
      const clean = stripThink(r.content);
      if (clean) lastText = clean;
      const amsg = { role: 'assistant', content: clean };
      if (r.calls.length) amsg.tool_calls = r.calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } }));
      msgs.push(amsg);
      if (!r.calls.length) break;
      for (const call of r.calls) {
        if (signal.aborted) throw new Error('aborted');
        let args = {};
        try { args = call.args && call.args.trim() ? JSON.parse(call.args) : {}; } catch (e) { msgs.push({ role: 'tool', tool_call_id: call.id, content: 'Error: bad JSON' }); continue; }
        if (call.name === 'subagent') { msgs.push({ role: 'tool', tool_call_id: call.id, content: 'Error: nested subagent not allowed.' }); continue; }
        const lbl = this.label(call.name, args);
        logLine(`· ${lbl[0]}(${one(lbl[1], 60)})`);
        try {
          const prep = this.prepare(call.name, args, signal, parentId);
          if (this.needsApproval(call.name, args)) {
            const dec = await this.ask(Object.assign({ id: call.id, name: call.name, label: ['Subagent · ' + lbl[0], lbl[1]] }, prep.preview || {}));
            if (dec === 'always' && !this.session.allow.includes(call.name)) this.session.allow.push(call.name);
            if (dec !== 'yes' && dec !== 'always') { msgs.push({ role: 'tool', tool_call_id: call.id, content: 'User declined.' }); continue; }
          }
          const res = await prep.run();
          msgs.push({ role: 'tool', tool_call_id: call.id, content: res.text });
        } catch (e) {
          if (signal.aborted) throw e;
          msgs.push({ role: 'tool', tool_call_id: call.id, content: 'Error: ' + e.message });
        }
      }
    }
    const report = lastText || '(subagent returned no text)';
    return { text: T.clip(report, 4000), out: one(report, 180) };
  }

  artifact(a) {
    const s = this.session;
    const type = EXT[a.type] ? a.type : 'markdown';
    if (typeof a.content !== 'string' || !a.content.trim()) throw new Error('content required');
    const id = String(a.id || a.title || 'artifact').toLowerCase().replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'artifact';
    const ext = type === 'code' ? (LANG_EXT[String(a.lang || '').toLowerCase()] || 'txt') : EXT[type];
    const dir = path.join(ARTS, s.id);
    fs.mkdirSync(dir, { recursive: true });
    const prev = s.artifacts[id];
    const version = prev ? prev.version + 1 : 1;
    const file = `${id}.${ext}`;
    fs.writeFileSync(path.join(dir, file), a.content, 'utf8');
    const info = { id, title: String(a.title || id), type, lang: a.lang || '', file, version, url: `/a/${s.id}/${file}` };
    s.artifacts[id] = info;
    this.emit('artifact', info);
    return { text: `Artifact "${info.title}" ${prev ? 'updated' : 'shown'} (id ${id}, v${version}).`, out: `${prev ? 'обновлён' : 'создан'} · v${version}`, artifact: info };
  }

  // After a completed turn: drop intermediate tool dumps, screenshots & chatter so only
  // the user's message and the concise final summary of what was done stay in context.
  collapseTurn(from, actions, rawUserText, files) {
    const ms = this.session.messages;
    if (from >= ms.length) return;
    // Only collapse if there were intermediate steps or images (simple Q&A is already 2 messages).
    const turn = ms.slice(from);
    const hasImages = turn.some(m => Array.isArray(m.content) && m.content.some(p => p && p.type === 'image_url'));
    if (turn.length <= 2 && !hasImages && !(files && files.length)) return;
    const lastAsst = [...turn].reverse().find(m => m.role === 'assistant');
    const finalText = lastAsst ? stripThink(lastAsst.content) : '';
    const fileList = files && files.length ? `\n[Attached files: ${files.map(f => f.name).join(', ')}]` : '';
    const userContent = (rawUserText || (hasImages ? '[Image]' : '')) + fileList;
    let asstContent;
    if (actions && actions.length) {
      asstContent = JSON.stringify({ done: actions.slice(0, 10), ans: finalText || 'ok' });
    } else {
      asstContent = finalText || '[Done]';
    }
    ms.splice(from, ms.length - from, { role: 'user', content: userContent.trim() || '[Request]' }, { role: 'assistant', content: asstContent });
  }

  // ───────────── context hygiene
  // Only called on context overflow (shrink): keeps normal turns append-only for KV-cache hits.
  compactTurn(from) {
    const ms = this.session.messages;
    for (let i = Math.max(0, from); i < ms.length; i++) {
      const m = ms[i];
      if (m.role === 'assistant' && m.tool_calls) {
        for (const tc of m.tool_calls) {
          let a;
          try { a = JSON.parse(tc.function.arguments); } catch (e) { continue; }
          let changed = false;
          if (typeof a.content === 'string' && a.content.length > 400) { a.content = `[${a.content.length} chars — saved; read the file if needed]`; changed = true; }
          for (const k of ['old', 'new']) if (typeof a[k] === 'string' && a[k].length > 300) { a[k] = a[k].slice(0, 200) + '…'; changed = true; }
          if (changed) tc.function.arguments = JSON.stringify(a);
        }
      } else if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > 1800) {
        m.content = T.clip(m.content, 1400) + '\n[trimmed from history]';
      } else if (Array.isArray(m.content) && m.content.some(p => p && p.type === 'image_url')) {
        this.stripImages(m);
      }
    }
  }
  stripImages(m) {
    if (!Array.isArray(m.content)) return;
    if (m._shot) { m.content = SHOT_PLACEHOLDER; return; }
    const texts = m.content.filter(p => p && p.type === 'text' && p.text).map(p => p.text);
    texts.push(SHOT_PLACEHOLDER);
    m.content = texts.join('\n');
  }
  trimShots(keep) {
    const withImg = this.session.messages.filter(m => Array.isArray(m.content) && m.content.some(p => p && p.type === 'image_url'));
    withImg.slice(0, Math.max(0, withImg.length - keep)).forEach(m => this.stripImages(m));
  }
  shrink() {
    const ms = this.session.messages;
    const before = JSON.stringify(ms).length;
    this.compactTurn(0);
    // drop oldest whole turns, keeping the last user turn
    const starts = ms.map((m, i) => (m.role === 'user' && !m._shot ? i : -1)).filter(i => i >= 0);
    if (starts.length > 1) ms.splice(0, starts[Math.floor(starts.length / 2)] || starts[starts.length - 1]);
    return JSON.stringify(ms).length < before;
  }
  // Ensure valid message sequence after abort/error.
  repair(from) {
    const ms = this.session.messages;
    const last = ms[ms.length - 1];
    if (last && last.role === 'assistant' && last.tool_calls) {
      for (const tc of last.tool_calls) ms.push({ role: 'tool', tool_call_id: tc.id, content: 'Interrupted.' });
    }
    // fill any tool call without a result (e.g. aborted mid-batch)
    for (let i = from; i < ms.length; i++) {
      const m = ms[i];
      if (m.role !== 'assistant' || !m.tool_calls) continue;
      const have = new Set();
      for (let j = i + 1; j < ms.length && ms[j].role !== 'assistant'; j++) if (ms[j].role === 'tool') have.add(ms[j].tool_call_id);
      const missing = m.tool_calls.filter(tc => !have.has(tc.id));
      let at = i + 1;
      while (at < ms.length && ms[at].role === 'tool') at++;
      missing.forEach(tc => ms.splice(at++, 0, { role: 'tool', tool_call_id: tc.id, content: 'Interrupted.' }));
    }
    const end = ms[ms.length - 1];
    if (end && end.role === 'user') {
      const partial = stripThink(this.partial);
      if (partial) ms.push({ role: 'assistant', content: partial + ' [interrupted]' });
      else if (end._shot) ms.push({ role: 'assistant', content: '[interrupted]' });
      else if (ms.length - 1 >= from) ms.push({ role: 'assistant', content: '[no answer: request failed or was interrupted]' });
    } else if (end && end.role === 'tool') {
      const partial = stripThink(this.partial);
      ms.push({ role: 'assistant', content: partial ? partial + ' [interrupted]' : '[interrupted]' });
    }
    this.partial = '';
  }

  async compactNow() {
    if (this.busy) throw new Error('Агент занят');
    this.busy = true; this.ac = new AbortController();
    this.emit('busy', { busy: true });
    try { await this.compact(false); }
    catch (e) { this.push({ t: 'error', text: e.message }); }
    finally { this.busy = false; this.emit('busy', { busy: false, session: this.summary() }); }
  }

  async compact(auto) {
    const s = this.session;
    if (s.messages.length < 2) throw new Error('Нечего сжимать');
    const lines = [];
    for (const m of s.messages) {
      const text = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.filter(c => c.type === 'text').map(c => c.text).join(' ') : '';
      if (m.role === 'user' && !m._shot) lines.push('USER: ' + T.clip(text, 2000));
      else if (m.role === 'assistant') {
        if (text) lines.push('ASSISTANT: ' + T.clip(text, 1500));
        (m.tool_calls || []).forEach(tc => lines.push(`TOOL ${tc.function.name}: ${one(tc.function.arguments, 200)}`));
      } else if (m.role === 'tool') lines.push('RESULT: ' + one(text, 300));
    }
    this.emit('status', { text: 'Сжимаю контекст…' });
    const body = {
      model: this.config.model, temperature: 0.2, max_tokens: 900, reasoning_effort: 'none',
      messages: [
        { role: 'system', content: 'Summarize this agent session so work can continue. Keep: user goals, decisions, files/paths touched, current state, open TODOs. Max 250 words, user\'s language.' },
        { role: 'user', content: T.clip(lines.join('\n'), 60000) }
      ]
    };
    const r = await this.lm.chat(body, {}, this.ac ? this.ac.signal : undefined);
    const summary = r.content.trim() || 'нет';
    const before = est(s.messages);
    s.messages = [{ role: 'user', content: 'Summary of the earlier conversation:\n' + summary }, { role: 'assistant', content: 'OK, continuing from the summary.' }];
    s.stats.last = est(s.messages);
    this.push({ t: 'summary', text: summary, before, after: s.stats.last });
    this.save();
    return summary;
  }

  async benchmark() {
    if (this.busy) throw new Error('Агент занят');
    if (!this.config.model) throw new Error('Модель не выбрана');
    this.busy = true;
    this.emit('busy', { busy: true });
    const ac = this.ac = new AbortController();
    const probe = async (label, sys, tools) => {
      const b = { model: this.config.model, messages: [{ role: 'system', content: sys }, { role: 'user', content: 'Reply with: OK' }], temperature: 0, max_tokens: 8, reasoning_effort: 'none' };
      if (tools && tools.length) b.tools = tools;
      const r = await this.lm.chat(b, {}, ac.signal);
      const u = r.usage || {};
      const prompt = u.prompt_tokens || est(b.messages) + est(tools || []);
      const comp = u.completion_tokens || Math.max(1, Math.round(r.chars / 3.6));
      const ttft = (r.tFirst || r.tEnd) - r.t0;
      const genSec = Math.max(0.05, (r.tEnd - (r.tFirst || r.t0)) / 1000);
      return { label, prompt, ttft, ppTps: prompt / Math.max(0.05, ttft / 1000), genTps: comp / genSec };
    };
    try {
      // Wake up slot so cold-start latency does not skew the benchmark rows
      await probe('ping', '{"agent":"LM Agent"}', []);
      const chatRes = await probe('Чат (0 tools)', this.system([], true), []);
      const allKeys = TOOL_ORDER.filter(k => (this.config.tools || {})[k]);
      const prevTurbo = this.config.turboTools;
      this.config.turboTools = true;
      const turboRes = await probe('Турбо (Zero-Schema)', this.system(allKeys, false), []);
      this.config.turboTools = prevTurbo;
      const nativeRes = await probe('Нативные (JSON Schema)', this.system(allKeys, true), allKeys.flatMap(k => T.GROUPS[k] || []));
      const rows = [chatRes, turboRes, nativeRes];
      const saved = Math.round((1 - turboRes.prompt / Math.max(1, nativeRes.prompt)) * 100);
      const md = `**Бенчмарк Prompt Processing (${this.config.model})**\n\n` +
        '| Режим | Токены входа | TTFT (чтение) | Prompt Proc. | Генерация |\n|---|---|---|---|---|\n' +
        rows.map(r => `| ${r.label} | ${r.prompt} | ${(r.ttft / 1000).toFixed(2)}с | ${Math.round(r.ppTps)} ток/с | ${r.genTps.toFixed(1)} ток/с |`).join('\n') +
        `\n\nЭкономия входных токенов в Турбо: **−${saved}%** (${nativeRes.prompt} → ${turboRes.prompt} ток.).`;
      this.push({ t: 'text', text: md });
      return rows;
    } catch (e) {
      this.push({ t: 'error', text: 'Бенчмарк: ' + e.message });
      throw e;
    } finally {
      this.busy = false;
      this.emit('busy', { busy: false, session: this.summary() });
    }
  }
}

module.exports = { Agent, DATA, ARTS };
