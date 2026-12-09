'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

// ───────────────────────── tool schemas (kept terse: every token here is paid on every request)
const str = d => (d ? { type: 'string', description: d } : { type: 'string' });
const int = d => (d ? { type: 'integer', description: d } : { type: 'integer' });
const fn = (name, description, properties, required) =>
  ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });

const GROUPS = {
  shell: [fn('sh', 'Run a PowerShell command in cwd. bg=true for servers/long jobs.',
    { cmd: str(), timeout: int('seconds, default 120'), bg: { type: 'boolean' } }, ['cmd'])],
  files: [
    fn('read', 'Read a text file with line numbers.', { path: str(), from: int(), to: int() }, ['path']),
    fn('write', 'Create or overwrite a file with full content.', { path: str(), content: str() }, ['path', 'content']),
    fn('edit', 'Replace an exact, unique snippet in a file.', { path: str(), old: str(), new: str() }, ['path', 'old', 'new'])
  ],
  artifact: [fn('artifact', 'Show rich output in the side panel. Reuse id to update.',
    { id: str('short slug'), title: str(), type: { type: 'string', enum: ['html', 'markdown', 'svg', 'code'] }, lang: str(), content: str('full content; html must be self-contained') },
    ['id', 'title', 'type', 'content'])],
  web: [
    fn('web_search', 'Search the web.', { q: str() }, ['q']),
    fn('fetch', 'Get readable text of a URL.', { url: str(), start: int('char offset') }, ['url'])
  ],
  computer: [fn('computer', 'Unlimited virtual multi-cursor desktop control. Spawn any number of named cursors (drawn as colored arrows), move/drag/path/batch across them.',
    {
      action: { type: 'string', enum: ['screenshot', 'click', 'double_click', 'right_click', 'middle_click', 'mouse_down', 'mouse_up', 'move', 'drag', 'path', 'scroll', 'type', 'key', 'key_down', 'key_up', 'wait', 'batch', 'cursors'] },
      cursor: str('cursor id, e.g. 1, hand_L, timeline'), button: { type: 'string', enum: ['left', 'right', 'middle'] },
      x: int(), y: int(), x2: int(), y2: int(), text: str(), keys: str('ctrl+s, g, r, s, shift'), dy: int('+down'), ms: int(),
      count: int('1-5 shots or N cursors to spawn'), interval_ms: int(),
      region: { type: 'object', properties: { x: int(), y: int(), w: int(), h: int() } },
      points: { type: 'array', items: { type: 'object' }, description: 'for path: [{x,y},...]' }, step_ms: int(), hold: { type: 'boolean' },
      steps: { type: 'array', items: { type: 'object' }, description: 'for batch: [{action,cursor,x,y,...}]' },
      op: { type: 'string', enum: ['spawn', 'list', 'clear', 'remove', 'overlay'] },
      items: { type: 'array', items: { type: 'object' }, description: 'for spawn: [{id,x,y},...]' }, enabled: { type: 'boolean' }
    }, ['action'])],
  subagent: [fn('subagent', 'Delegate a subtask to an isolated subagent with a fresh context; returns only its final summary.',
    { task: str(), role: str(), tools: { type: 'array', items: { type: 'string' }, description: 'files,shell,web,computer' }, max_steps: int() }, ['task'])]
};

const SAFE = new Set(['read', 'web_search', 'fetch', 'artifact', 'subagent']);
const EDITS = new Set(['write', 'edit']);

// ───────────────────────── helpers
function resolve(cwd, p) {
  if (!p) throw new Error('path required');
  p = String(p).replace(/^~(?=[\\/]|$)/, require('os').homedir());
  return path.resolve(cwd, p);
}
function rel(cwd, p) {
  const r = path.relative(cwd, p);
  return r && !r.startsWith('..') && !path.isAbsolute(r) ? r : p;
}
function clip(text, max = 8000) {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6), tail = max - head;
  return text.slice(0, head) + `\n…[${text.length - max} chars cut]…\n` + text.slice(-tail);
}
function readText(file) {
  const buf = fs.readFileSync(file);
  if (buf.length > 4 * 1024 * 1024) throw new Error('file too large (>4MB)');
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.toString('utf16le').slice(1);
  if (buf.subarray(0, 8000).includes(0)) throw new Error('binary file');
  return buf.toString('utf8').replace(/^\uFEFF/, '');
}

// Line diff: trims common prefix/suffix, LCS on the middle, returns hunks with context.
function diff(a, b, context = 2) {
  const A = a === '' ? [] : a.replace(/\r\n/g, '\n').split('\n');
  const B = b === '' ? [] : b.replace(/\r\n/g, '\n').split('\n');
  let s = 0;
  while (s < A.length && s < B.length && A[s] === B[s]) s++;
  let ea = A.length, eb = B.length;
  while (ea > s && eb > s && A[ea - 1] === B[eb - 1]) { ea--; eb--; }
  const a1 = A.slice(s, ea), b1 = B.slice(s, eb);
  let ops = [];
  if (a1.length * b1.length <= 2500000) {
    const n = a1.length, m = b1.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
      dp[i][j] = a1[i] === b1[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a1[i] === b1[j]) { ops.push([' ', a1[i]]); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push(['-', a1[i++]]);
      else ops.push(['+', b1[j++]]);
    }
    while (i < n) ops.push(['-', a1[i++]]);
    while (j < m) ops.push(['+', b1[j++]]);
  } else {
    ops = a1.map(l => ['-', l]).concat(b1.map(l => ['+', l]));
  }
  const all = A.slice(0, s).map(l => [' ', l]).concat(ops, A.slice(ea).map(l => [' ', l]));
  // number lines & keep context
  let na = 1, nb = 1, add = 0, del = 0;
  const numbered = all.map(([t, l]) => {
    const row = { t, l, n: t === '-' ? na : nb };
    if (t !== '+') na++;
    if (t !== '-') nb++;
    if (t === '+') add++; if (t === '-') del++;
    return row;
  });
  const keep = new Array(numbered.length).fill(false);
  numbered.forEach((r, i) => { if (r.t !== ' ') for (let k = i - context; k <= i + context; k++) if (k >= 0 && k < keep.length) keep[k] = true; });
  const lines = [];
  let gap = false;
  numbered.forEach((r, i) => {
    if (keep[i]) { lines.push(r); gap = false; }
    else if (!gap) { lines.push({ t: '…' }); gap = true; }
  });
  if (lines.length && lines[0].t === '…') lines.shift();
  if (lines.length && lines[lines.length - 1].t === '…') lines.pop();
  return { add, del, lines: lines.slice(0, 400) };
}

// ───────────────────────── shell
function killTree(pid) { try { execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {}); } catch (e) { /* ignore */ } }

const PRELUDE = "$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8;";
function sh(cwd, args, signal, onOutput, maxOut = 6000) {
  const cmd = String(args.cmd || '');
  if (!cmd.trim()) throw new Error('cmd required');
  const timeout = Math.min(Math.max(Number(args.timeout) || 120, 1), 1800) * 1000;
  return new Promise(resolvePromise => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PRELUDE + cmd],
      { cwd, windowsHide: true, detached: false });
    let out = '', done = false, timer = null;
    const collect = d => { const s = d.toString('utf8'); out += s; if (out.length > 400000) out = out.slice(-200000); onOutput && onOutput(s); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const finish = text => {
      if (done) return; done = true;
      clearTimeout(timer); signal && signal.removeEventListener('abort', onAbort);
      resolvePromise(text);
    };
    const onAbort = () => { killTree(child.pid); finish(clip(out, maxOut) + '\n[interrupted]'); };
    signal && signal.addEventListener('abort', onAbort);
    if (args.bg) {
      setTimeout(() => finish(`started in background, pid ${child.pid}\n` + clip(out, Math.min(3000, maxOut))), 4000);
      child.on('exit', code => finish(`exited early (${code})\n` + clip(out, Math.min(3000, maxOut))));
      child.unref();
      return;
    }
    timer = setTimeout(() => { killTree(child.pid); finish(clip(out, maxOut) + `\n[timeout after ${timeout / 1000}s]`); }, timeout);
    child.on('error', e => finish('error: ' + e.message));
    child.on('exit', code => finish((code ? `exit ${code}\n` : '') + (clip(out.replace(/\s+$/, ''), maxOut) || '(no output)')));
  });
}

// ───────────────────────── web
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';
function decodeEntities(s) {
  return s.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|nbsp|#39);/gi, (m, e) => {
    e = e.toLowerCase();
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[e] || m;
  });
}
function htmlToText(html) {
  let s = html.replace(/<(script|style|noscript|svg|head|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<a\s[^>]*href="(http[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (m, href, t) => { const x = t.replace(/<[^>]+>/g, '').trim(); return x ? `[${x}](${href})` : ' '; })
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)[^>]*>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ').replace(/<h([1-6])[^>]*>/gi, (m, n) => '\n' + '#'.repeat(+n) + ' ')
    .replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s).replace(/[ \t\f\v\u00a0]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n');
  return s.trim();
}
async function webSearch(args, signal) {
  const q = String(args.q || args.query || '').trim();
  if (!q) throw new Error('q required');
  const r = await fetch('https://www.bing.com/search?format=rss&setlang=ru&q=' + encodeURIComponent(q),
    { headers: { 'user-agent': UA }, signal: AbortSignal.any([signal, AbortSignal.timeout(15000)].filter(Boolean)) });
  const xml = await r.text();
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 8).map(m => {
    const g = tag => { const x = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(m[1]); return x ? decodeEntities(x[1].replace(/<!\[CDATA\[|\]\]>/g, '')).trim() : ''; };
    return `${g('title')}\n${g('link')}\n${g('description').slice(0, 220)}`;
  });
  return items.length ? items.join('\n\n') : 'no results';
}
async function fetchUrl(args, signal, size = 5500) {
  let url = String(args.url || '').trim();
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html,text/plain,application/json,*/*' }, redirect: 'follow',
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)].filter(Boolean)) });
  const type = r.headers.get('content-type') || '';
  if (!/text|json|xml|javascript/.test(type)) return `HTTP ${r.status}, ${type} — not text`;
  let body = await r.text();
  if (/html/.test(type)) body = htmlToText(body);
  const start = Math.max(0, Number(args.start) || 0);
  const part = body.slice(start, start + size);
  return `HTTP ${r.status} ${r.url}\n` + part + (body.length > start + size ? `\n…[more: start=${start + size} of ${body.length}]` : '');
}

// ───────────────────────── desktop helper (persistent PowerShell process)
class Computer {
  constructor() { this.proc = null; this.queue = new Map(); this.seq = 0; this.buf = ''; }
  start() {
    if (this.proc) return;
    this.proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'computer.ps1')], { windowsHide: true });
    this.proc.stdout.on('data', d => {
      this.buf += d.toString('utf8');
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
        if (!line.startsWith('{')) continue;
        try { const j = JSON.parse(line); const cb = this.queue.get(j.id); if (cb) { this.queue.delete(j.id); cb(j); } } catch (e) { /* ignore */ }
      }
    });
    this.proc.stderr.on('data', () => {});
    this.proc.on('exit', () => { this.proc = null; for (const cb of this.queue.values()) cb({ ok: false, error: 'helper exited' }); this.queue.clear(); });
  }
  call(cmd, ms = 30000) {
    this.start();
    const id = ++this.seq;
    return new Promise(res => {
      const t = setTimeout(() => { this.queue.delete(id); res({ ok: false, error: 'timeout' }); }, ms);
      this.queue.set(id, j => { clearTimeout(t); res(j); });
      this.proc.stdin.write(JSON.stringify(Object.assign({ id }, cmd)) + '\n');
    });
  }
  stop() { if (this.proc) { try { this.proc.kill(); } catch (e) { /* ignore */ } } }
}

module.exports = { GROUPS, SAFE, EDITS, resolve, rel, clip, readText, diff, sh, webSearch, fetchUrl, htmlToText, Computer, killTree };
