'use strict';
// Minimal streaming client for LM Studio's OpenAI-compatible API.

const http = require('node:http');
const { execFile } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const { est } = require('./context');

const IDLE_MS = 180000;
function prefillTimeout(tokens) {
  // Large CPU-offloaded models can process only a few tokens per second.
  return Math.min(30 * 60000, Math.max(IDLE_MS, 90000 + Math.ceil(tokens * 400)));
}

function localHTTP(url) {
  const u = new URL(url);
  return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
}

// A long local prefill can outlast fetch's internal header/body deadlines.
// The per-request abort controller owns both deadlines for the loopback transport.
function postChat(url, payload, signal, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  const headers = { 'content-type': 'application/json', ...extraHeaders };
  if (!localHTTP(url)) return fetch(url, { method: 'POST', headers, body, signal });
  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: 'POST', signal, headers: { ...headers, 'content-length': Buffer.byteLength(body) }
    }, res => {
      const text = async () => {
        const parts = [];
        for await (const chunk of res) parts.push(chunk);
        return Buffer.concat(parts).toString('utf8');
      };
      resolve({
        status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300,
        headers: { get: key => res.headers[key.toLowerCase()] },
        body: res, text, json: async () => JSON.parse(await text())
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

// Read only the loaded model state, never its prompt or log contents.
function waitingStatus(url, model, report) {
  if (!report) return () => {};
  const local = localHTTP(url) && process.platform === 'win32' && new URL(url).port === '1234';
  const cli = path.join(os.homedir(), '.lmstudio', 'bin', 'lms.exe');
  let active = true;
  let timer;
  const tick = () => {
    if (!active) return;
    if (!local) return report('Ожидаю первый токен от сервера…');
    execFile(cli, ['ps', '--json'], { timeout: 5000, windowsHide: true }, (err, output) => {
      if (!active) return;
      let status;
      try {
        const m = JSON.parse(output).find(x => x.identifier === model);
        status = m?.status?.toLowerCase().replace(/[^a-z]/g, '');
      } catch { /* Optional CLI absent or older version. */ }
      const label = {
        processingprompt: 'LM Studio обрабатывает запрос…',
        loading: 'LM Studio загружает модель…',
        generating: 'Модель готовит ответ…',
        predicting: 'Модель готовит ответ…',
        idle: 'Модель свободна, ожидаю данные от сервера…'
      }[status];
      report(label || 'Ожидаю первый токен от LM Studio…');
      if (!err && status) timer = setTimeout(tick, 20000);
    });
  };
  timer = setTimeout(tick, 10000);
  return () => { active = false; clearTimeout(timer); };
}

const THINK_OPEN = ['<think>', '<reasoning>', '<thought>', '<|thought|>'];
const THINK_CLOSE_RE = /<\/(?:think|reasoning|thought)>|<\|\/thought\|>/;
const THINK_MAX_TAG = 14;

class ThinkSplitter {
  // Routes inline <think>/<reasoning>/<thought>/<|thought|> blocks in content to the reasoning channel.
  constructor(onAnswer, onReasoning) {
    this.onAnswer = onAnswer; this.onReasoning = onReasoning;
    this.phase = 0; // 0 = undecided, 1 = thinking, 2 = answer
    this.buf = '';
  }
  push(text) {
    if (!text) return;
    if (this.phase === 2) return this.onAnswer(text);
    this.buf += text;
    if (this.phase === 0) {
      const t = this.buf.trimStart();
      if (!t) return;
      const open = THINK_OPEN.find(tag => t.startsWith(tag));
      if (open) { this.buf = t.slice(open.length); this.phase = 1; }
      else if (THINK_OPEN.some(tag => tag.startsWith(t)) && t.length < THINK_MAX_TAG) return;
      else { this.phase = 2; const b = this.buf; this.buf = ''; return this.onAnswer(b); }
    }
    // phase 1: look for closing tag
    const m = THINK_CLOSE_RE.exec(this.buf);
    if (m) {
      const before = this.buf.slice(0, m.index), after = this.buf.slice(m.index + m[0].length);
      if (before) this.onReasoning(before);
      this.buf = ''; this.phase = 2;
      const rest = after.replace(/^\s+/, '');
      if (rest) this.onAnswer(rest);
      return;
    }
    // keep a tail that could be a partial closing tag
    if (this.buf.length > THINK_MAX_TAG) {
      this.onReasoning(this.buf.slice(0, -THINK_MAX_TAG));
      this.buf = this.buf.slice(-THINK_MAX_TAG);
    }
  }
  flush() {
    if (!this.buf) return;
    if (this.phase === 1) this.onReasoning(this.buf); else this.onAnswer(this.buf);
    this.buf = '';
  }
}

// Filters <tc>...</tc> and <tool_call>...</tool_call> out of live UI text stream
// so raw JSON tool payloads don't flood Markdown rendering at 60 FPS, while reporting
// live toolgen progress (name + char count). Respects JSON strings so literal </tc>
// inside file contents doesn't close a block prematurely.
class TurboStreamFilter {
  constructor(onText, onTool) {
    this.onText = onText;
    this.onTool = onTool;
    this.inTag = null; // null | 'tc' | 'tool_call'
    this.buf = '';
    this.tagBuf = '';
    this.toolIdx = 0;
    this.toolName = '';
    this.inStr = false;
    this.esc = false;
    this.braceDepth = 0;
    this.seenBrace = false;
  }
  push(chunk) {
    if (!chunk) return;
    let s = this.buf + chunk;
    this.buf = '';
    while (s.length) {
      if (!this.inTag) {
        const i1 = s.indexOf('<tc>');
        const i2 = s.indexOf('<tool_call>');
        let idx = -1, tag = null, openLen = 0;
        if (i1 >= 0 && (i2 < 0 || i1 < i2)) { idx = i1; tag = 'tc'; openLen = 4; }
        else if (i2 >= 0) { idx = i2; tag = 'tool_call'; openLen = 11; }
        if (idx >= 0) {
          if (idx > 0 && this.onText) this.onText(s.slice(0, idx));
          s = s.slice(idx + openLen);
          this.inTag = tag;
          this.tagBuf = '';
          this.toolName = '';
          this.inStr = false;
          this.esc = false;
          this.braceDepth = 0;
          this.seenBrace = false;
          continue;
        }
        // Keep trailing fragment if it could be start of '<tc>' or '<tool_call>'
        const lt = s.lastIndexOf('<');
        if (lt >= 0 && s.length - lt < 11) {
          const tail = s.slice(lt);
          if ('<tc>'.startsWith(tail) || '<tool_call>'.startsWith(tail)) {
            if (lt > 0 && this.onText) this.onText(s.slice(0, lt));
            this.buf = tail;
            return;
          }
        }
        if (this.onText) this.onText(s);
        return;
      } else {
        const closeTag = '</' + this.inTag + '>';
        let closedAt = -1;
        for (let i = 0; i < s.length; i++) {
          const ch = s[i];
          if (this.inStr) {
            if (this.esc) this.esc = false;
            else if (ch === '\\') this.esc = true;
            else if (ch === '"') this.inStr = false;
          } else {
            if (ch === '"') this.inStr = true;
            else if (ch === '{') { this.braceDepth++; this.seenBrace = true; }
            else if (ch === '}') { this.braceDepth = Math.max(0, this.braceDepth - 1); }
            else if (ch === '<' && (!this.seenBrace || this.braceDepth === 0)) {
              if (s.startsWith(closeTag, i)) { closedAt = i; break; }
              if (s.length - i < closeTag.length && closeTag.startsWith(s.slice(i))) {
                this.tagBuf += s.slice(0, i);
                this.buf = s.slice(i);
                this._emitProgress();
                return;
              }
            }
          }
        }
        if (closedAt >= 0) {
          this.tagBuf += s.slice(0, closedAt);
          this._emitProgress();
          this.toolIdx++;
          this.inTag = null;
          this.tagBuf = '';
          s = s.slice(closedAt + closeTag.length);
          continue;
        }
        this.tagBuf += s;
        this._emitProgress();
        return;
      }
    }
  }
  _emitProgress() {
    if (!this.toolName) {
      const m = /"(?:n|name)"\s*:\s*"([^"]+)"/.exec(this.tagBuf);
      if (m) this.toolName = m[1];
    }
    if (this.onTool) this.onTool(this.toolIdx, this.toolName || 'tool', this.tagBuf.length);
  }
  flush() {
    if (!this.inTag && this.buf && this.onText) this.onText(this.buf);
    this.buf = '';
  }
}

// String-aware parser for inline <tc>...</tc>, <tool_call>...</tool_call>, and [tc[:name]]...[/tc[:name]] blocks.
// Handles literal </tc> inside JSON string values and optional ```json fences.
function parseInlineCalls(raw) {
  const calls = [];
  const spans = [];
  const src = String(raw || '');
  let pos = 0, invalid = false;
  const OPEN_RE = /<(tc|tool_call)>|\[(tc|tool_call)(?::([\w.-]+))?\]/g;
  while (pos < src.length) {
    OPEN_RE.lastIndex = pos;
    const m = OPEN_RE.exec(src);
    if (!m) break;
    const openIdx = m.index;
    const openLen = m[0].length;
    const isBracket = m[0].startsWith('[');
    const tag = m[1] || m[2];
    const hintedName = m[3] || '';
    // Examples in Markdown are not instructions. An ambiguous batch must be regenerated.
    const before = src.slice(pos, openIdx);
    if ((before.match(/`/g) || []).length % 2 || (before.match(/~~~/g) || []).length % 2) {
      invalid = true;
      break;
    }
    const closeTags = isBracket
      ? (hintedName ? [`[/${tag}:${hintedName}]`, `[/${tag}]`] : [`[/${tag}]`])
      : [`</${tag}>`];
    const closeLead = isBracket ? '[' : '<';
    let i = openIdx + openLen;
    let inStr = false, esc = false, depth = 0, seenBrace = false, closeIdx = -1, closeLen = 0;
    for (; i < src.length; i++) {
      const ch = src[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else {
        if (ch === '"') inStr = true;
        else if (ch === '{') { depth++; seenBrace = true; }
        else if (ch === '}') depth = Math.max(0, depth - 1);
        else if (ch === closeLead && (!seenBrace || depth === 0)) {
          const hit = closeTags.find(ct => src.startsWith(ct, i));
          if (hit) { closeIdx = i; closeLen = hit.length; break; }
        }
      }
    }
    if (closeIdx < 0) {
      invalid = true;
      break;
    }
    let inner = src.slice(openIdx + openLen, closeIdx).trim();
    inner = inner.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    try {
      const j = JSON.parse(inner);
      const name = (j && (j.n || j.name)) || hintedName;
      if (name && typeof name === 'string') {
        const args = j && (j.a !== undefined ? j.a : (j.arguments !== undefined ? j.arguments : (j.parameters !== undefined ? j.parameters : (j.n || j.name ? {} : j))));
        calls.push({ id: '', name: String(name), args: typeof args === 'string' ? args : JSON.stringify(args) });
        spans.push([openIdx, closeIdx + closeLen]);
      } else invalid = true;
    } catch { invalid = true; }
    pos = closeIdx + closeLen;
  }
  if (!spans.length || invalid) return { calls: [], clean: src, invalid };
  let clean = '', cur = 0;
  for (const [a, b] of spans) { clean += src.slice(cur, a); cur = b; }
  clean += src.slice(cur);
  return { calls, clean: clean.trim() };
}

// Detect degenerate repetition loops inside <think> on quantized MoE models.
function hasThinkLoop(text) {
  if (!text || text.length < 1400) return false;
  const win = text.slice(-1600);
  for (const len of [64, 40]) {
    const needle = win.slice(-len).trim();
    if (needle.length < 28) continue;
    let count = 0, idx = 0;
    while ((idx = win.indexOf(needle, idx)) >= 0) {
      count++;
      idx += Math.max(1, Math.floor(needle.length / 2));
      if (count >= 3) return true;
    }
  }
  return false;
}

function isMoEModel(id, arch) {
  const s = `${id || ''} ${arch || ''}`;
  return /moe|mixtral|a\d+(?:\.\d+)?b|qwen[34].*a\d+b|gemma4.*a\d+b|deepseek|gpt-oss|glm-4\.5-air|nemotron.*moe/i.test(s);
}

// Known model families with strictly verified chat_template reasoning_effort levels
// when the server's /v1/models endpoint omits reasoning capabilities metadata.
function inferModelEfforts(id, arch) {
  const s = `${id || ''} ${arch || ''}`;
  if (/muse[-_ ]?glimmer|glimmer[-_ ]?1\.5/i.test(s)) return ['low', 'medium', 'high', 'xhigh'];
  if (/qwen4/i.test(s)) return ['off', 'low', 'high', 'xhigh'];
  if (/nemochonk|mistral[-_ ]?5/i.test(s)) return ['low', 'high', 'max'];
  if (/glm[-_ ]?5/i.test(s)) return ['low', 'high'];
  if (/gpt[-_ ]?oss/i.test(s)) return ['low', 'medium', 'high'];
  return undefined;
}

// Use the loaded instance ID (including custom aliases) to avoid a second JIT load.
function listModels(data) {
  return data.filter(m => m.type === 'llm').flatMap(m => {
    const cap = m.capabilities || {};
    const instances = m.loaded_instances || [];
    return (instances.length ? instances : [null]).map(instance => {
      const cfg = instance?.config || {};
      return {
        id: instance?.id || m.key, key: m.key, loaded: !!instance, ctx: cfg.context_length || null,
        maxCtx: m.max_context_length || null, batch: cfg.eval_batch_size, parallel: cfg.parallel,
        flash: cfg.flash_attention, vision: cap.vision, tools: cap.trained_for_tool_use,
        efforts: Array.isArray(cap.reasoning?.allowed_options) ? cap.reasoning.allowed_options
          : cap.reasoning === false || cap.reasoning === null ? [] : undefined,
        quant: m.quantization?.name || '', arch: m.architecture, bytes: m.size_bytes,
        moe: isMoEModel(m.key, m.architecture)
      };
    });
  });
}

function modelError(text, status) {
  const oom = /bad allocation|cuda error|resource allocation failed|out of memory/i.test(text);
  const err = new Error(oom
    ? 'LM Studio: не хватает VRAM или ОЗУ. Проверь загруженные экземпляры, уменьши окно или выбери меньшую модель.'
    : 'LM Studio' + (status ? ' ' + status : '') + ': ' + text.slice(0, 600));
  err.context = !oom && /context|n_ctx|too long|exceed|overflow/i.test(text);
  return err;
}

class LMStudio {
  constructor(getBase, getApiKey) {
    this.getBase = getBase || (() => '');
    this.getApiKey = getApiKey || (() => '');
    this.flags = { usage: true, effort: true };
    this.effortCap = Object.create(null);
    this.negotiated = new Set();
    this.onEffortCapChange = null;
    this.inFlight = false;
    this.warmAc = null;
    this.warmPromise = null;
    this.callSeq = 0;
  }
  base() { return String(this.getBase() || 'http://127.0.0.1:1234').replace(/\/+$/, '').replace(/\/v1$/, ''); }
  authHeaders(extra = {}) {
    const key = String(this.getApiKey() || '').trim();
    const base = { 'user-agent': 'lm-agent/1.3', 'bypass-tunnel-reminder': 'true', 'ngrok-skip-browser-warning': 'true', ...extra };
    return key ? { ...base, authorization: 'Bearer ' + key } : base;
  }

  reset() {
    this.effortCap = Object.create(null);
    this.negotiated.clear();
    this.flags = { usage: true, effort: true };
  }

  async models() {
    const headers = this.authHeaders();
    try {
      const r = await fetch(this.base() + '/api/v1/models', { headers, signal: AbortSignal.timeout(4000) });
      if (r.ok) {
        const { models } = await r.json();
        if (Array.isArray(models)) {
          const list = listModels(models);
          for (const m of list) {
            // /api/v1/models may advertise off/on while /v1/chat only accepts
            // none/low/medium/high. Keep the chat endpoint's answer on refresh.
            if (this.negotiated.has(m.id)) {
              const cap = this.effortCap[m.id];
              if (Array.isArray(cap)) m.efforts = cap.slice();
              else if (cap === 'off') m.efforts = [];
            } else if (m.efforts) {
              this.effortCap[m.id] = m.efforts.length ? m.efforts : 'off';
            }
          }
          return list;
        }
      }
    } catch { /* older server */ }
    try {
      const r = await fetch(this.base() + '/api/v0/models', { headers, signal: AbortSignal.timeout(4000) });
      if (r.ok) {
        const j = await r.json();
        return j.data.filter(m => m.type !== 'embeddings').map(m => {
          const cap = this.negotiated.has(m.id) ? this.effortCap[m.id] : undefined;
          const efforts = Array.isArray(cap) ? cap.slice() : cap === 'off' ? [] : inferModelEfforts(m.id, m.arch);
          if (efforts && !this.negotiated.has(m.id)) this.effortCap[m.id] = efforts.length ? efforts : 'off';
          return {
            id: m.id, loaded: m.state === 'loaded', vision: m.type === 'vlm',
            tools: (m.capabilities || []).includes('tool_use'),
            efforts,
            ctx: m.loaded_context_length || null, maxCtx: m.max_context_length || null,
            quant: m.quantization || '', arch: m.arch || '', moe: isMoEModel(m.id, m.arch)
          };
        });
      }
    } catch (e) { /* fall through */ }
    const r = await fetch(this.base() + '/v1/models', { headers, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error('LM Studio HTTP ' + r.status);
    const j = await r.json();
    return j.data.filter(m => !/embed/i.test(m.id)).map(m => {
      const mods = Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities : null;
      const llamaNativeTools = m.owned_by === 'llamacpp' && /qwen[234]|muse[-_ ]?glimmer|glimmer|llama-?3|deepseek|glm|gemma|mistral|gpt-oss/i.test(m.id);
      const negCap = this.negotiated.has(m.id) ? this.effortCap[m.id] : undefined;
      const apiEfforts = Array.isArray(m.capabilities?.reasoning?.allowed_options)
        ? m.capabilities.reasoning.allowed_options
        : Array.isArray(m.reasoning_efforts) ? m.reasoning_efforts : undefined;
      const efforts = Array.isArray(negCap) ? negCap.slice()
        : negCap === 'off' ? []
        : apiEfforts ?? inferModelEfforts(m.id, m.meta?.general_architecture || m.arch || '');
      if (efforts && !this.negotiated.has(m.id)) this.effortCap[m.id] = efforts.length ? efforts : 'off';
      return {
        id: m.id,
        loaded: true,
        vision: mods ? mods.includes('image') : undefined,
        tools: llamaNativeTools ? true : undefined,
        efforts,
        ctx: m.meta?.n_ctx || null,
        maxCtx: m.meta?.n_ctx_train || null,
        quant: m.meta?.ftype || '',
        moe: isMoEModel(m.id, '')
      };
    });
  }

  async contextLength(model) {
    try {
      const r = await fetch(this.base() + '/api/v0/models/' + encodeURIComponent(model), { headers: this.authHeaders(), signal: AbortSignal.timeout(3000) });
      if (r.ok) { const j = await r.json(); return j.loaded_context_length || null; }
    } catch (e) { /* ignore */ }
    try {
      const r = await fetch(this.base() + '/v1/models', { headers: this.authHeaders(), signal: AbortSignal.timeout(4000) });
      if (r.ok) {
        const j = await r.json();
        const found = (j.data || []).find(m => m.id === model);
        if (found?.meta?.n_ctx) return found.meta.n_ctx;
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  clampEffort(model, effort) {
    if (!effort) return undefined;
    const cap = this.effortCap[model];
    if (!cap) {
      // Default to LM Studio / OpenAI standard values: none, minimal, low, medium, high, xhigh
      if (effort === 'off') return 'none';
      if (effort === 'on') return 'medium';
      if (effort === 'max') return 'xhigh';
      return effort;
    }
    if (cap === 'off') return undefined;
    if (cap === 'binary') return (effort === 'off' || effort === 'none') ? 'off' : 'on';
    if (Array.isArray(cap)) {
      const has = v => cap.includes(v);
      if (has(effort)) return effort;
      if (effort === 'off' || effort === 'none') {
        if (has('none')) return 'none';
        if (has('off')) return 'off';
        return has('minimal') ? 'minimal' : has('low') ? 'low' : cap[0];
      }
      if (effort === 'on') return has('on') ? 'on' : has('medium') ? 'medium' : has('low') ? 'low' : cap[cap.length - 1];
      const order = ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'on'];
      const idx = order.indexOf(effort);
      if (idx >= 0) {
        for (let i = idx; i < order.length; i++) if (has(order[i])) return order[i];
      }
      return cap.find(v => !['off', 'none'].includes(v)) || cap[0];
    }
    if (cap === 'high' && (effort === 'max' || effort === 'xhigh')) return 'high';
    if (cap === 'xhigh' && effort === 'max') return 'xhigh';
    return effort;
  }

  _nextEffortOnError(model, effort, text) {
    if (!effort || !/reasoning/i.test(text)) return { retry: false, effort };
    const m = /(?:supported\s+(?:values|settings|options|levels)|expected\s+(?:one\s+of|values?|levels?)|allowed\s+(?:values|options|levels)|must\s+be\s+one\s+of)[^:\n]*:\s*([^\n.]+)/i.exec(text);
    const rawVals = m?.[1].toLowerCase().match(/\b(none|off|on|minimal|low|medium|high|xhigh|max)\b/g);
    const vals = rawVals ? [...new Set(rawVals)] : null;
    if (vals?.length) {
      this.effortCap[model] = vals;
      this.negotiated.add(model);
      this.onEffortCapChange?.(model, vals.slice());
      const mapped = this.clampEffort(model, effort);
      if (mapped !== effort) return { retry: true, effort: mapped };
    }
    // Never bounce indefinitely between "off" and "none".
    if (effort === 'none' && !this.effortCap[model]) {
      this.effortCap[model] = 'binary';
      return { retry: true, effort: 'off' };
    }
    if (effort === 'xhigh') {
      this.effortCap[model] = 'high';
      return { retry: true, effort: 'high' };
    }
    this.effortCap[model] = 'off';
    this.negotiated.add(model);
    this.onEffortCapChange?.(model, []);
    return { retry: true, effort: undefined };
  }

  async cancelWarmup() {
    if (!this.warmAc) return;
    try { this.warmAc.abort(); } catch (e) { /* ignore */ }
    const p = this.warmPromise;
    if (p) { try { await p; } catch (e) { /* ignore */ } }
  }

  // Pre-compute KV-cache for a static prefix (or full compressed session) while idle.
  // Cancellable immediately when a real user request arrives.
  async warmup(body) {
    if (this.inFlight || !body || !body.model) return false;
    const ac = new AbortController();
    this.warmAc = ac;
    const timeout = setTimeout(() => ac.abort(), 20000);
    this.inFlight = true;
    const run = (async () => {
      try {
        let effort = this.clampEffort(body.model, body.reasoning_effort);
        for (let attempt = 0; attempt < 4; attempt++) {
          if (ac.signal.aborted) return false;
          const payload = {
            model: body.model,
            messages: body.messages.concat([{ role: 'user', content: '.' }]),
            temperature: body.temperature,
            max_tokens: 1,
            stream: false
          };
          if (this.flags.effort && effort) payload.reasoning_effort = effort;
          if (body.tools && body.tools.length) payload.tools = body.tools;
          const r = await fetch(this.base() + '/v1/chat/completions', {
            method: 'POST', headers: this.authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify(payload), signal: ac.signal
          });
          if (r.ok) { await r.arrayBuffer(); return true; }
          const text = await r.text().catch(() => '');
          const nxt = this._nextEffortOnError(body.model, effort, text);
          if (nxt.retry) { effort = nxt.effort; continue; }
          return false;
        }
        return false;
      } catch (e) { return false; }
      finally {
        clearTimeout(timeout);
        if (this.warmAc === ac) { this.warmAc = null; this.warmPromise = null; }
        this.inFlight = false;
      }
    })();
    this.warmPromise = run;
    return run;
  }

  // body: OpenAI chat payload (without stream flags).
  // on: {text, reasoning, tool}
  // opts: { turboFilter?: boolean, maxThinkChars?: number, detectThinkLoop?: boolean }
  async chat(body, on = {}, signal, opts = {}) {
    const started = Date.now();
    await this.cancelWarmup();
    if (this.inFlight) throw new Error('Предыдущий запрос к LM Studio ещё выполняется.');
    this.inFlight = true;
    try {
      let slot = body.id_slot;
      let effort = this.clampEffort(body.model, body.reasoning_effort);
      for (let attempt = 0; attempt < 6; attempt++) {
        const payload = { model: body.model, messages: body.messages, temperature: body.temperature };
        if (body.max_tokens > 0) payload.max_tokens = body.max_tokens;
        if (this.flags.effort && effort) payload.reasoning_effort = effort;
        else if (this.flags.effort && !effort && (body.reasoning_effort === 'none' || body.reasoning_effort === 'off') && this.effortCap[body.model] !== 'off' && !Array.isArray(this.effortCap[body.model])) {
          payload.chat_template_kwargs = { enable_thinking: false };
        }
        if (body.tools && body.tools.length) payload.tools = body.tools;
        if (Number.isInteger(slot)) payload.id_slot = slot;
        payload.stream = true;
        if (this.flags.usage) payload.stream_options = { include_usage: true };

        const reqAc = new AbortController();
        const onOuterAbort = () => reqAc.abort();
        signal?.throwIfAborted();
        signal?.addEventListener('abort', onOuterAbort, { once: true });
        const url = this.base() + '/v1/chat/completions';
        const firstMs = opts.firstTokenTimeoutMs || opts.timeoutMs ||
          prefillTimeout(opts.promptEst ?? (est(body.messages) + est(body.tools)));
        let timedOut = false, streaming = false;
        const stopStatus = waitingStatus(url, body.model, on.waiting);
        const expire = () => { timedOut = true; reqAc.abort(); };
        let timer = setTimeout(expire, firstMs);
        const progress = () => {
          if (streaming) return timer.refresh();
          streaming = true;
          stopStatus();
          clearTimeout(timer);
          timer = setTimeout(expire, opts.timeoutMs || IDLE_MS);
        };
        try {
          const res = await postChat(url, payload, reqAc.signal, this.authHeaders());
          if (!res.ok) {
            const text = await res.text();
            if (slot != null && [400,404,422].includes(res.status) && /slot/i.test(text)) {
              slot = undefined;
              opts.onSlotRejected?.();
              continue;
            }
            if (this.flags.usage && /stream_options|include_usage/i.test(text)) { this.flags.usage = false; continue; }
            const nxt = this._nextEffortOnError(body.model, effort, text);
            if (nxt.retry) { effort = nxt.effort; continue; }
            throw modelError(text, res.status);
          }
          return await this.read(res, on, { ...opts, started, progress }, reqAc, signal);
        } catch (e) {
          if (timedOut) throw new Error(streaming
            ? 'LM Studio долго не передаёт данные. Поток ответа остановился.'
            : `LM Studio слишком долго готовит ответ (${Math.ceil(firstMs / 1000)} с). Проверь очередь модели. Для больших файлов выбери быстрый профиль.`);
          if (e.message === 'fetch failed' || e.code === 'ECONNREFUSED') throw new Error('Нет связи с LM Studio (' + this.base() + '). Проверь адрес и запуск сервера.');
          throw e;
        } finally {
          stopStatus();
          clearTimeout(timer);
          signal?.removeEventListener('abort', onOuterAbort);
        }
      }
      throw new Error('LM Studio отклонил запрос.');
    } finally {
      this.inFlight = false;
    }
  }

  async read(res, on, opts = {}, reqAc = null, outerSignal = null) {
    const out = {
      content: '', rawContent: '', reasoning: '', calls: [], finish: null,
      usage: null, stats: null, cachedTokens: null,
      t0: opts.started ?? Date.now(), tFirst: 0, tEnd: 0, chars: 0,
      thinkAborted: null // 'loop' | 'budget' | null
    };
    const first = () => { if (!out.tFirst) out.tFirst = Date.now(); };
    const maxThinkChars = Number(opts.maxThinkChars) || 0;
    const checkLoop = opts.detectThinkLoop !== false;
    let nextLoopCheck = 1400;

    const turboFilter = opts.turboFilter
      ? new TurboStreamFilter(t => on.text && on.text(t), (i, name, n) => on.tool && on.tool(i, name, n))
      : null;

    const onAnswerChunk = t => {
      first();
      out.rawContent += t;
      out.chars += t.length;
      if (turboFilter) turboFilter.push(t);
      else { out.content += t; on.text && on.text(t); }
    };
    const onReasonChunk = t => {
      first();
      out.reasoning += t;
      out.chars += t.length;
      on.reasoning && on.reasoning(t);
      if (reqAc && !out.thinkAborted && !out.rawContent) {
        if (maxThinkChars > 0 && out.reasoning.length >= maxThinkChars) {
          out.thinkAborted = 'budget';
          reqAc.abort();
        } else if (checkLoop && out.reasoning.length >= nextLoopCheck) {
          nextLoopCheck = out.reasoning.length + 450;
          if (hasThinkLoop(out.reasoning)) {
            out.thinkAborted = 'loop';
            reqAc.abort();
          }
        }
      }
    };

    const split = new ThinkSplitter(onAnswerChunk, onReasonChunk);
    const accept = pkt => {
      if (pkt.error) throw modelError(typeof pkt.error === 'string' ? pkt.error : String(pkt.error.message || 'Ошибка потока LM Studio'));
      if (pkt.usage) {
        out.usage = pkt.usage;
        const c = pkt.usage.prompt_tokens_details && pkt.usage.prompt_tokens_details.cached_tokens;
        if (typeof c === 'number') out.cachedTokens = c;
      }
      if (pkt.stats) {
        out.stats = pkt.stats;
        if (typeof pkt.stats.cached_tokens === 'number') out.cachedTokens = pkt.stats.cached_tokens;
      }
      if (pkt.timings) {
        const t = pkt.timings;
        out.stats = Object.assign({}, out.stats, {
          prompt_tokens_per_second: typeof t.prompt_per_second === 'number' ? t.prompt_per_second : out.stats?.prompt_tokens_per_second,
          tokens_per_second: typeof t.predicted_per_second === 'number' ? t.predicted_per_second : out.stats?.tokens_per_second,
          cached_tokens: typeof t.cache_n === 'number' ? t.cache_n : out.stats?.cached_tokens
        });
        if (typeof t.cache_n === 'number') out.cachedTokens = t.cache_n;
      }
      const ch = pkt.choices && pkt.choices[0];
      if (!ch) return;
      if (ch.finish_reason) out.finish = ch.finish_reason;
      const d = ch.delta || ch.message || {};
      if (d.content || d.reasoning_content || d.reasoning || d.tool_calls?.length) { first(); opts.progress?.(); }
      const r = d.reasoning_content || d.reasoning;
      if (r) onReasonChunk(r);
      if (d.content) split.push(d.content);
      if (Array.isArray(d.tool_calls)) {
        d.tool_calls.forEach((tc, i) => {
          first();
          const idx = typeof tc.index === 'number' ? tc.index : i;
          if (!Number.isInteger(idx) || idx < 0 || idx >= 64) throw new Error('Некорректный номер вызова инструмента');
          const slot = out.calls[idx] || (out.calls[idx] = { id: '', name: '', args: '' });
          if (tc.id) slot.id = tc.id;
          const fn = tc.function || {};
          if (fn.name && fn.name !== slot.name) slot.name += fn.name;
          if (fn.arguments) {
            const a = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments);
            slot.args += a; out.chars += a.length;
          }
          on.tool && on.tool(idx, slot.name, slot.args.length);
        });
      }
    };

    const type = (res.headers.get('content-type') || '').toLowerCase();
    try {
      if (!type.includes('event-stream')) {
        accept(await res.json());
      } else {
        const decoder = new TextDecoder();
        let buf = '', done = false;
        const consume = line => {
          if (!line.startsWith('data:')) return;
          const data = line.slice(5).trim();
          if (!data) return;
          if (data === '[DONE]') { done = true; return; }
          let pkt;
          try { pkt = JSON.parse(data); }
          catch { throw new Error('Повреждён фрагмент ответа LM Studio. Действия отменены.'); }
          accept(pkt);
        };
        for await (const chunk of res.body) {
          buf += decoder.decode(chunk, { stream: true });
          let i;
          while (!done && !out.thinkAborted && (i = buf.indexOf('\n')) >= 0) {
            consume(buf.slice(0, i));
            buf = buf.slice(i + 1);
          }
          if (done || out.thinkAborted) break;
        }
        if (!done && !out.thinkAborted) consume(buf + decoder.decode());
        if (!done && !out.finish && !out.thinkAborted) throw new Error('Поток LM Studio оборвался. Неполные действия отменены.');
      }
    } catch (e) {
      if (out.thinkAborted && !(outerSignal && outerSignal.aborted)) {
        // Intentional abort due to <think> loop/budget guard; caller will handle cleanly.
      } else {
        throw e;
      }
    }
    split.flush();
    if (turboFilter) turboFilter.flush();
    out.tEnd = Date.now();
    out.calls = out.calls.filter(Boolean);
    if (!turboFilter) {
      out.content = out.rawContent;
    }
    // Parse inline zero-schema tool calls (<tc>...</tc>, <tool_call>...</tool_call>, or [tc[:name]]...[/tc]).
    if (turboFilter && !out.calls.length && /(?:<(?:tc|tool_call)>|\[(?:tc|tool_call)(?::[\w.-]+)?\])/.test(out.rawContent)) {
      const parsed = parseInlineCalls(out.rawContent);
      out.invalidCall = parsed.invalid || !parsed.calls.length;
      if (parsed.calls.length) {
        out.calls = parsed.calls;
        out.content = parsed.clean;
      } else if (turboFilter) {
        out.content = out.rawContent;
      }
    } else if (turboFilter) {
      out.content = out.rawContent;
    }
    out.calls.forEach(c => { if (!c.id) c.id = 'call_' + (++this.callSeq); });
    return out;
  }
}

module.exports = { LMStudio, prefillTimeout, listModels, inferModelEfforts, ThinkSplitter, TurboStreamFilter, parseInlineCalls, hasThinkLoop, isMoEModel };
