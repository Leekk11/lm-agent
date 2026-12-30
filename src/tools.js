'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile, execFileSync } = require('child_process');

// ───────────────────────── tool schemas (ultra-terse for fast prefill; every token is paid on every step)
const str = d => (d ? { type: 'string', description: d } : { type: 'string' });
const int = d => (d ? { type: 'integer', description: d } : { type: 'integer' });
const bool = { type: 'boolean' };
const fn = (name, description, properties, required) =>
  ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });

const GROUPS = {
  shell: [fn('sh', 'PowerShell 5.1 cmd in cwd', { cmd: str(), timeout: int(), bg: bool }, ['cmd'])],
  files: [
    fn('read', 'Read lines, character offset or find text', { path: str(), from: int(), to: int(), find: str(), start: int() }, ['path']),
    fn('write', 'Write file', { path: str(), content: str() }, ['path', 'content']),
    fn('edit', 'Edit text', { path: str(), old: str(), new: str() }, ['path', 'old', 'new'])
  ],
  artifact: [fn('artifact', 'Panel UI/doc',
    { id: str(), title: str(), type: { type: 'string', enum: ['html', 'markdown', 'svg', 'code'] }, lang: str(), content: str() },
    ['id', 'title', 'type', 'content'])],
  web: [
    fn('web_search', 'Search', { q: str() }, ['q']),
    fn('fetch', 'Page URL or search result number', { url: str(), start: int(), find: str() }, ['url'])
  ],
  computer: [fn('computer', 'Desktop: screenshot(count,rx,ry,rw,rh)|click|double_click|right_click|middle_click|mouse_down|mouse_up|move|drag|path(points)|scroll(dy)|type(text)|key|key_down|key_up|wait(ms)|batch(steps)|cursors(op:spawn|list|clear|remove|overlay,items,count)',
    {
      action: str(), cursor: str(), button: str(),
      x: int(), y: int(), x2: int(), y2: int(), text: str(), keys: str(), dy: int(), ms: int(),
      count: int(), interval_ms: int(), rx: int(), ry: int(), rw: int(), rh: int(),
      points: { type: 'array', items: { type: 'object' } }, step_ms: int(), hold: bool,
      steps: { type: 'array', items: { type: 'object' } },
      op: str(), items: { type: 'array', items: { type: 'object' } }, enabled: bool
    }, ['action'])],
  blender: [fn('blender', 'Direct Blender 3D control (never use Explorer to open Blender). action: info | run (headless Python bpy script to create/edit/save/export .blend) | gui (launch Blender window in foreground with optional blend/script) | render (render camera preview image of blend/script and return it for visual inspection)',
    {
      action: { type: 'string', enum: ['info', 'run', 'gui', 'render'] },
      script: str('Inline Python bpy code (auto-saved to .py in cwd)'),
      path: str('Path to existing .py script'),
      blend: str('Path to .blend file'),
      out: str('Output image path for render (.jpg or .png)'),
      width: int('Render width px (default 960)'),
      height: int('Render height px (default 540)'),
      samples: int('Render samples (default 24)'),
      engine: str('BLENDER_EEVEE | BLENDER_EEVEE_NEXT | CYCLES (auto-fallback)'),
      args: str('Extra args passed after --'),
      timeout: int('Timeout seconds (default 180)')
    }, ['action'])],
  subagent: [fn('subagent', 'Subtask in clean ctx',
    { task: str(), role: str(), tools: { type: 'array', items: { type: 'string' } }, max_steps: int() }, ['task'])]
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
  if (fs.statSync(file).size > 4 * 1024 * 1024) throw new Error('file too large (>4MB)');
  const buf = fs.readFileSync(file);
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
  if (a1.length && b1.length && (a1.length + 1) * (b1.length + 1) <= 2500000 && a1.length <= 50000) {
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

function cleanShellOut(s) {
  return String(s || '')
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/^[^\n]*\r(?!\n)/gm, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\s+$/, '');
}

const PRELUDE = "chcp 65001 > $null;$ProgressPreference='SilentlyContinue';[Console]::InputEncoding=[Text.Encoding]::UTF8;[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8;";

// Persistent PowerShell 5.1 worker: avoids 0.5-1s cold start per command AND guarantees
// UTF-8 encoding even on PowerShell parse errors (no CP866 mojibake).
class PersistentShell {
  constructor() {
    this.proc = null;
    this.cur = null;
    this.buf = '';
    this.seq = 0;
    this.queue = Promise.resolve();
  }
  _start() {
    if (this.proc) return;
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
      { windowsHide: true, detached: false });
    this.proc = p;
    this.buf = '';
    const onChunk = d => {
      if (this.proc !== p) return;
      const s = d.toString('utf8');
      this.buf += s;
      this._drain();
    };
    p.stdout.setEncoding('utf8').on('data', onChunk);
    p.stderr.setEncoding('utf8').on('data', onChunk);
    p.stdin.on('error', () => { if (this.proc === p) this.kill(); });
    p.on('exit', code => {
      if (this.proc !== p) return;
      this.proc = null;
      if (this.cur) {
        const c = this.cur;
        this.cur = null;
        if (this.buf) { c.out += this.buf; this.buf = ''; }
        c.finish(code || 0);
      }
    });
    p.on('error', e => {
      if (this.proc !== p) return;
      this.proc = null;
      if (this.cur) {
        const c = this.cur;
        this.cur = null;
        c.out += '\nerror: ' + e.message;
        c.finish(1);
      }
    });
    p.stdin.write(PRELUDE + '\n');
  }
  _drain() {
    const c = this.cur;
    if (!c) {
      if (this.buf.length > 65536) this.buf = '';
      return;
    }
    const marker = c.marker;
    const idx = this.buf.indexOf(marker);
    if (idx >= 0) {
      const nl = this.buf.indexOf('\n', idx);
      if (nl < 0) return; // wait for exit code line to finish
      const before = this.buf.slice(0, idx);
      const codeStr = this.buf.slice(idx + marker.length, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (before) {
        c.out += before;
        if (c.out.length > 400000) c.out = c.out.slice(-200000);
        c.onOutput && c.onOutput(before);
      }
      this.cur = null;
      c.finish(parseInt(codeStr, 10) || 0);
      return;
    }
    // Emit safe prefix while keeping tail that might hold a partial marker
    const keep = marker.length + 12;
    if (this.buf.length > keep) {
      const emit = this.buf.slice(0, -keep);
      this.buf = this.buf.slice(-keep);
      c.out += emit;
      if (c.out.length > 400000) c.out = c.out.slice(-200000);
      c.onOutput && c.onOutput(emit);
    }
  }
  kill() {
    const p = this.proc;
    this.proc = null;
    this.buf = '';
    if (p && p.pid) killTree(p.pid);
    const c = this.cur;
    this.cur = null;
    c?.finish(1, '[interrupted]');
  }
  run(cwd, cmd, timeoutMs, signal, onOutput, maxOut) {
    const job = () => new Promise(resolvePromise => {
      if (signal && signal.aborted) return resolvePromise('[interrupted]');
      this._start();
      const id = ++this.seq;
      const marker = `__LM_SH_END_${id}__:`;
      let done = false, timer = null;
      const ctx = {
        marker, out: '', onOutput,
        finish: (code, suffix) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal && signal.removeEventListener('abort', onAbort);
          const cleaned = clip(cleanShellOut(ctx.out), maxOut);
          if (suffix) return resolvePromise((cleaned ? cleaned + '\n' : '') + suffix);
          resolvePromise((code ? `exit ${code}\n` : '') + (cleaned || '(no output)'));
        }
      };
      const onAbort = () => {
        if (this.cur === ctx) this.cur = null;
        this.kill();
        ctx.finish(1, '[interrupted]');
      };
      signal && signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        if (this.cur === ctx) this.cur = null;
        this.kill();
        ctx.finish(1, `[timeout after ${timeoutMs / 1000}s]`);
      }, timeoutMs);
      this.cur = ctx;
      this.buf = '';
      const cwdB64 = Buffer.from(String(cwd), 'utf8').toString('base64');
      const cmdB64 = Buffer.from(String(cmd), 'utf8').toString('base64');
      const line = `& { $ErrorActionPreference='Continue'; $global:LASTEXITCODE=0; $__ec=0; try { Set-Location -LiteralPath ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${cwdB64}'))); $__c=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${cmdB64}')); $__sb=[scriptblock]::Create($__c); & $__sb *>&1 | Out-String -Stream -Width 220 | ForEach-Object { [Console]::Out.WriteLine($_) }; if (-not $? -and $global:LASTEXITCODE -eq 0) { $__ec=1 } elseif ($global:LASTEXITCODE) { $__ec=$global:LASTEXITCODE } } catch { [Console]::Out.WriteLine($_.Exception.Message); $__ec=1 }; [Console]::Out.WriteLine('${marker}' + $__ec); [Console]::Out.Flush() }\n`;
      try {
        this.proc.stdin.write(line);
      } catch (e) {
        if (this.cur === ctx) this.cur = null;
        this.kill();
        ctx.finish(1, 'error: ' + e.message);
      }
    });
    const next = this.queue.then(job, job);
    this.queue = next.catch(() => {});
    return next;
  }
}

const persistentShell = new PersistentShell();
function stopShell() { persistentShell.kill(); }

function sh(cwd, args, signal, onOutput, maxOut = 6000) {
  const cmd = String(args.cmd || '');
  if (!cmd.trim()) throw new Error('cmd required');
  const timeout = Math.min(Math.max(Number(args.timeout) || 120, 1), 1800) * 1000;
  if (!args.bg) return persistentShell.run(cwd, cmd, timeout, signal, onOutput, maxOut);
  return new Promise(resolvePromise => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PRELUDE + cmd],
      { cwd, windowsHide: true, detached: false });
    let out = '', done = false;
    const collect = d => { if (done) return; const s = d.toString('utf8'); out += s; if (out.length > 400000) out = out.slice(-200000); onOutput && onOutput(s); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const finish = text => {
      if (done) return; done = true;
      clearTimeout(timer);
      signal && signal.removeEventListener('abort', onAbort);
      resolvePromise(text);
    };
    const onAbort = () => { killTree(child.pid); finish(clip(cleanShellOut(out), maxOut) + '\n[interrupted]'); };
    signal && signal.addEventListener('abort', onAbort);
    const timer = setTimeout(() => finish(`started in background, pid ${child.pid}\n` + clip(cleanShellOut(out), Math.min(2500, maxOut))), 500);
    child.on('exit', code => finish(`exited early (${code})\n` + clip(cleanShellOut(out), Math.min(2500, maxOut))));
    child.on('error', e => finish('error: ' + e.message));
    child.unref();
  });
}

// ───────────────────────── web
const { search, fetchUrl, htmlToText } = require('./web');
async function webSearch(args, signal) { return (await search(args, signal)).text; }

// ───────────────────────── desktop helper (persistent PowerShell process)
class Computer {
  constructor() { this.proc = null; this.queue = new Map(); this.seq = 0; this.buf = ''; }
  start() {
    if (this.proc) return;
    this.proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'computer.ps1')], { windowsHide: true });
    this.proc.stdout.setEncoding('utf8').on('data', d => {
      this.buf += d.toString('utf8');
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
        if (!line.startsWith('{')) continue;
        try { const j = JSON.parse(line); const cb = this.queue.get(j.id); if (cb) { this.queue.delete(j.id); cb(j); } } catch (e) { /* ignore */ }
      }
    });
    this.proc.stderr.on('data', () => {});
    const p = this.proc;
    const stopped = () => { if (this.proc === p) this.stop(); };
    p.on('error', stopped);
    p.stdin.on('error', stopped);
    p.on('exit', stopped);
  }
  call(cmd, ms = 30000) {
    this.start();
    const id = ++this.seq;
    return new Promise(res => {
      const t = setTimeout(() => { this.queue.delete(id); this.stop(); res({ ok: false, error: 'timeout' }); }, ms);
      this.queue.set(id, j => { clearTimeout(t); res(j); });
      this.proc.stdin.write(JSON.stringify(Object.assign({ id }, cmd)) + '\n');
    });
  }
  stop() {
    const p = this.proc;
    this.proc = null;
    this.buf = '';
    if (p) { try { p.kill(); } catch { /* already stopped */ } }
    for (const cb of this.queue.values()) cb({ ok: false, error: 'helper stopped' });
    this.queue.clear();
  }
}

// ───────────────────────── blender helper
function findBlenderExe() {
  const cands = [];
  if (process.env.BLENDER_EXE) cands.push(process.env.BLENDER_EXE);
  cands.push('C:\\Program Files (x86)\\Steam\\steamapps\\common\\Blender\\blender.exe');
  try {
    const bf = 'C:\\Program Files\\Blender Foundation';
    if (fs.existsSync(bf)) {
      const dirs = fs.readdirSync(bf).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const d of dirs) cands.push(path.join(bf, d, 'blender.exe'));
    }
  } catch { /* ignore */ }
  for (const c of cands) {
    try { if (c && fs.existsSync(c)) return c; } catch { /* ignore */ }
  }
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['blender'], { encoding: 'utf8', timeout: 2500, windowsHide: true });
    const first = out.split(/\r?\n/).map(s => s.trim()).find(Boolean);
    if (first && fs.existsSync(first)) return first;
  } catch { /* ignore */ }
  return '';
}

const BLENDER_EXE = findBlenderExe();

function runProc(exe, cliArgs, cwd, timeoutMs, signal, onOutput, maxOut = 8000) {
  return new Promise(resolvePromise => {
    if (signal?.aborted) return resolvePromise({ code: 1, text: '[interrupted]' });
    const child = spawn(exe, cliArgs, { cwd, windowsHide: true, detached: false });
    let out = '', done = false;
    const collect = d => {
      if (done) return;
      const s = d.toString('utf8');
      out += s;
      if (out.length > 400000) out = out.slice(-200000);
      onOutput && onOutput(s);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const finish = (code, suffix) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const cleaned = clip(cleanShellOut(out), maxOut);
      if (suffix) return resolvePromise({ code: code || 1, text: (cleaned ? cleaned + '\n' : '') + suffix });
      resolvePromise({ code: code || 0, text: (code ? `exit ${code}\n` : '') + (cleaned || '(no output)') });
    };
    const onAbort = () => { killTree(child.pid); finish(1, '[interrupted]'); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { killTree(child.pid); finish(1, `[timeout after ${Math.round(timeoutMs / 1000)}s]`); }, timeoutMs);
    child.on('exit', code => finish(code ?? 0));
    child.on('error', e => finish(1, 'error: ' + e.message));
  });
}

function splitExtraArgs(strArgs) {
  if (!strArgs || typeof strArgs !== 'string') return [];
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(strArgs))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function renderHelperSource(outFile, opts) {
  const fmt = /\.png$/i.test(outFile) ? 'PNG' : 'JPEG';
  return [
    'import bpy, mathutils',
    `OUT_PATH = ${JSON.stringify(outFile)}`,
    `FMT = ${JSON.stringify(fmt)}`,
    `W = ${opts.width}`,
    `H = ${opts.height}`,
    `SAMPLES = ${opts.samples}`,
    `REQ_ENGINE = ${JSON.stringify(opts.engine || '')}`,
    'scene = bpy.context.scene',
    'avail = [item.identifier for item in scene.render.bl_rna.properties["engine"].enum_items]',
    'order = ([REQ_ENGINE] if REQ_ENGINE else []) + ["BLENDER_EEVEE", "BLENDER_EEVEE_NEXT", "CYCLES", "BLENDER_WORKBENCH"]',
    'for eng in order:',
    '    if eng in avail:',
    '        scene.render.engine = eng',
    '        break',
    'scene.render.resolution_x = W',
    'scene.render.resolution_y = H',
    'scene.render.resolution_percentage = 100',
    'scene.render.filepath = OUT_PATH',
    'scene.render.image_settings.file_format = FMT',
    'if FMT == "JPEG":',
    '    scene.render.image_settings.quality = 85',
    'if scene.render.engine in ("BLENDER_EEVEE", "BLENDER_EEVEE_NEXT") and hasattr(scene, "eevee"):',
    '    if hasattr(scene.eevee, "taa_render_samples"):',
    '        scene.eevee.taa_render_samples = SAMPLES',
    'elif scene.render.engine == "CYCLES" and hasattr(scene, "cycles"):',
    '    scene.cycles.samples = SAMPLES',
    'if scene.camera is None:',
    '    objs = [o for o in scene.objects if o.type in ("MESH", "CURVE", "SURFACE", "FONT", "META")]',
    '    if objs:',
    '        pts = [o.matrix_world @ mathutils.Vector(c) for o in objs for c in o.bound_box]',
    '        mn = mathutils.Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))',
    '        mx = mathutils.Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))',
    '        center = (mn + mx) * 0.5',
    '        radius = max((mx - mn).length * 0.5, 1.0)',
    '    else:',
    '        center = mathutils.Vector((0.0, 0.0, 0.0))',
    '        radius = 2.0',
    '    cam_data = bpy.data.cameras.new("LMAgentPreviewCam")',
    '    cam_data.lens = 38.0',
    '    cam_obj = bpy.data.objects.new("LMAgentPreviewCam", cam_data)',
    '    scene.collection.objects.link(cam_obj)',
    '    cam_obj.location = center + mathutils.Vector((radius * 1.45, -radius * 1.75, radius * 1.1))',
    '    direction = center - cam_obj.location',
    '    cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()',
    '    scene.camera = cam_obj',
    'if not any(o.type == "LIGHT" for o in scene.objects):',
    '    ldata = bpy.data.lights.new("LMAgentPreviewSun", type="SUN")',
    '    ldata.energy = 3.0',
    '    lobj = bpy.data.objects.new("LMAgentPreviewSun", ldata)',
    '    scene.collection.objects.link(lobj)',
    '    lobj.rotation_euler = (0.75, 0.25, 0.85)',
    'bpy.ops.render.render(write_still=True)',
    'print(f"LMAGENT_RENDER_OK engine={scene.render.engine} out={OUT_PATH}")'
  ].join('\n');
}

async function blender(cwd, args, signal, onOutput, maxOut = 8000) {
  const exe = findBlenderExe();
  if (!exe) throw new Error('Blender executable not found on this PC. Set BLENDER_EXE or install Blender.');
  const act = String(args.action || '').toLowerCase();
  if (!['info', 'run', 'gui', 'render'].includes(act)) {
    throw new Error('blender action must be one of: info, run, gui, render');
  }
  const timeoutMs = Math.min(Math.max(Number(args.timeout) || 180, 5), 1800) * 1000;
  const extra = splitExtraArgs(args.args);

  if (act === 'info') {
    const ver = await runProc(exe, ['--version'], cwd, 15000, signal, null, 1500);
    const firstLine = ver.text.split(/\r?\n/).find(l => /blender/i.test(l)) || ver.text.split(/\r?\n/)[0] || '';
    let procs = '(none)';
    if (process.platform === 'win32') {
      try {
        const ps = await sh(cwd, { cmd: 'Get-Process blender -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id): $($_.MainWindowTitle)" }', timeout: 8 }, signal, null, 1000);
        if (ps && !/^\(no output\)$/.test(ps.trim())) procs = ps.trim();
      } catch { /* ignore */ }
    }
    const text = `Blender: ${firstLine.trim()}\nExecutable: ${exe}\nCWD: ${cwd}\nRunning Blender windows:\n${procs}`;
    return { text, out: firstLine.trim() || exe };
  }

  let scriptFile = null;
  if (typeof args.script === 'string' && args.script.trim()) {
    scriptFile = args.path ? resolve(cwd, args.path) : path.join(cwd, act === 'gui' ? '_blender_gui.py' : '_blender_run.py');
    fs.mkdirSync(path.dirname(scriptFile), { recursive: true });
    fs.writeFileSync(scriptFile, args.script, 'utf8');
  } else if (args.path) {
    scriptFile = resolve(cwd, args.path);
    if (!fs.existsSync(scriptFile)) throw new Error('Script not found: ' + rel(cwd, scriptFile));
  }

  let blendFile = null;
  if (args.blend) {
    blendFile = resolve(cwd, args.blend);
    if (!fs.existsSync(blendFile)) throw new Error('Blend file not found: ' + rel(cwd, blendFile));
  }

  if (act === 'run') {
    if (!scriptFile) throw new Error('Provide script (inline Python bpy code) or path (.py file) for blender run.');
    const cli = ['--background', ...(blendFile ? [blendFile] : []), '--python-exit-code', '1', '--python', scriptFile, ...(extra.length ? ['--', ...extra] : [])];
    const r = await runProc(exe, cli, cwd, timeoutMs, signal, onOutput, maxOut);
    const header = `Script: ${rel(cwd, scriptFile)}` + (blendFile ? ` | Blend: ${rel(cwd, blendFile)}` : '');
    const text = r.code ? r.text : `${header}\n${r.text}`;
    return { text, out: r.text };
  }

  if (act === 'gui') {
    const cli = [...(blendFile ? [blendFile] : []), ...(scriptFile ? ['--python', scriptFile] : []), ...(extra.length ? ['--', ...extra] : [])];
    const child = spawn(exe, cli, { cwd, detached: true, stdio: 'ignore', windowsHide: false });
    const pid = child.pid;
    child.unref();
    await new Promise(r => setTimeout(r, 1500));
    if (process.platform === 'win32' && !signal?.aborted) {
      const focusCmd = [
        'Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public class LmWin { [DllImport(\\"user32.dll\\")] public static extern bool ShowWindow(IntPtr h, int n); [DllImport(\\"user32.dll\\")] public static extern bool SetForegroundWindow(IntPtr h); }" -ErrorAction SilentlyContinue;',
        `for ($i=0; $i -lt 12; $i++) { $p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if (-not $p) { $p = Get-Process blender -ErrorAction SilentlyContinue | Sort-Object StartTime -Descending | Select-Object -First 1 }; if ($p -and $p.MainWindowHandle -ne 0) { [LmWin]::ShowWindow($p.MainWindowHandle, 9) | Out-Null; [LmWin]::SetForegroundWindow($p.MainWindowHandle) | Out-Null; Write-Output "focused:$($p.Id):$($p.MainWindowTitle)"; break }; Start-Sleep -Milliseconds 300 }`
      ].join(' ');
      try { await sh(cwd, { cmd: focusCmd, timeout: 10 }, signal, null, 500); } catch { /* ignore */ }
    }
    const details = [
      `Blender GUI launched in foreground (PID ${pid}).`,
      blendFile ? `Blend: ${rel(cwd, blendFile)}` : null,
      scriptFile ? `Startup script: ${rel(cwd, scriptFile)}` : null,
      'Blender is now open on screen. Use blender(action:"run"/"render") for fast scripted edits & visual checks, or computer(action:"screenshot") if you need to inspect or click inside the live window.'
    ].filter(Boolean).join('\n');
    return { text: details, out: `Blender GUI PID ${pid}` + (blendFile ? ` · ${rel(cwd, blendFile)}` : '') };
  }

  // act === 'render'
  if (!blendFile && !scriptFile) throw new Error('Provide blend, script, or path for blender render.');
  const outFile = args.out ? resolve(cwd, args.out) : path.join(cwd, '_blender_preview.jpg');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const width = Math.min(2048, Math.max(256, Math.floor(Number(args.width) || 960)));
  const height = Math.min(2048, Math.max(256, Math.floor(Number(args.height) || 540)));
  const samples = Math.min(256, Math.max(1, Math.floor(Number(args.samples) || 24)));
  const engine = String(args.engine || '').trim();
  const helper = path.join(os.tmpdir(), `lmagent_blender_render_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.py`);
  fs.writeFileSync(helper, renderHelperSource(outFile, { width, height, samples, engine }), 'utf8');
  try {
    const cli = ['--background', ...(blendFile ? [blendFile] : []), '--python-exit-code', '1',
      ...(scriptFile ? ['--python', scriptFile] : []),
      '--python', helper,
      ...(extra.length ? ['--', ...extra] : [])];
    const r = await runProc(exe, cli, cwd, timeoutMs, signal, onOutput, maxOut);
    if (r.code) return { text: r.text, out: r.text };
    if (!fs.existsSync(outFile)) throw new Error('Render finished but output image was not created: ' + rel(cwd, outFile));
    const buf = fs.readFileSync(outFile);
    const mime = /\.png$/i.test(outFile) ? 'image/png' : 'image/jpeg';
    const image = buf.length <= 4 * 1024 * 1024 ? `data:${mime};base64,${buf.toString('base64')}` : undefined;
    const kb = (buf.length / 1024).toFixed(1);
    const text = `Rendered ${rel(cwd, outFile)} (${width}x${height}, ${kb} KB).\n` + clip(r.text, 2000);
    return { text, out: `${rel(cwd, outFile)} (${width}×${height}, ${kb} КБ)`, ...(image ? { image } : {}) };
  } finally {
    try { fs.unlinkSync(helper); } catch { /* ignore */ }
  }
}

module.exports = { GROUPS, SAFE, EDITS, BLENDER_EXE, findBlenderExe, blender, resolve, rel, clip, readText, diff, sh, stopShell, search, webSearch, fetchUrl, htmlToText, Computer, killTree };
