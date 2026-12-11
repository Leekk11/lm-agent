'use strict';
// Minimal streaming client for LM Studio's OpenAI-compatible API.

class ThinkSplitter {
  // Routes inline <think>…</think> blocks in content to the reasoning channel.
  constructor(onAnswer, onReasoning) {
    this.onAnswer = onAnswer; this.onReasoning = onReasoning;
    this.phase = 0; // 0 = undecided, 1 = thinking, 2 = answer
    this.buf = '';
  }
  push(text) {
    if (this.phase === 2) return this.onAnswer(text);
    this.buf += text;
    if (this.phase === 0) {
      const t = this.buf.trimStart();
      const open = ['<think>', '<reasoning>'].find(tag => t.startsWith(tag));
      if (open) { this.buf = t.slice(open.length); this.phase = 1; }
      else if (['<think>', '<reasoning>'].some(tag => tag.startsWith(t)) && t.length < 12) return;
      else { this.phase = 2; const b = this.buf; this.buf = ''; return this.onAnswer(b); }
    }
    // phase 1: look for closing tag
    const m = /<\/(think|reasoning)>/.exec(this.buf);
    if (m) {
      const before = this.buf.slice(0, m.index), after = this.buf.slice(m.index + m[0].length);
      if (before) this.onReasoning(before);
      this.buf = ''; this.phase = 2;
      const rest = after.replace(/^\s+/, '');
      if (rest) this.onAnswer(rest);
      return;
    }
    // keep a tail that could be a partial closing tag
    const keep = 12;
    if (this.buf.length > keep) {
      this.onReasoning(this.buf.slice(0, -keep));
      this.buf = this.buf.slice(-keep);
    }
  }
  flush() {
    if (!this.buf) return;
    if (this.phase === 1) this.onReasoning(this.buf); else this.onAnswer(this.buf);
    this.buf = '';
  }
}

class LMStudio {
  constructor(getBase) {
    this.getBase = getBase;
    this.flags = { usage: true, effort: true };
    this.effortCap = {}; // model -> max supported effort ('high' | 'xhigh' | 'none')
    this.inFlight = false;
    this.callSeq = 0;
  }
  base() { return String(this.getBase() || 'http://127.0.0.1:1234').replace(/\/+$/, '').replace(/\/v1$/, ''); }

  async models() {
    try {
      const r = await fetch(this.base() + '/api/v0/models', { signal: AbortSignal.timeout(4000) });
      if (r.ok) {
        const j = await r.json();
        return j.data.filter(m => m.type !== 'embeddings').map(m => ({
          id: m.id, loaded: m.state === 'loaded', vision: m.type === 'vlm',
          tools: (m.capabilities || []).includes('tool_use'),
          ctx: m.loaded_context_length || null, maxCtx: m.max_context_length || null, quant: m.quantization || ''
        }));
      }
    } catch (e) { /* fall through */ }
    const r = await fetch(this.base() + '/v1/models', { signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error('LM Studio HTTP ' + r.status);
    const j = await r.json();
    return j.data.filter(m => !/embed/i.test(m.id)).map(m => ({ id: m.id }));
  }

  async contextLength(model) {
    try {
      const r = await fetch(this.base() + '/api/v0/models/' + encodeURIComponent(model), { signal: AbortSignal.timeout(3000) });
      if (r.ok) { const j = await r.json(); return j.loaded_context_length || j.max_context_length || null; }
    } catch (e) { /* ignore */ }
    return null;
  }

  clampEffort(model, effort) {
    const cap = this.effortCap[model];
    if (!effort || !cap) return effort;
    if (cap === 'off') return undefined;
    if (cap === 'binary') return (effort === 'off' || effort === 'none') ? effort : 'on';
    if (cap === 'high' && (effort === 'max' || effort === 'xhigh')) return 'high';
    if (cap === 'xhigh' && effort === 'max') return 'xhigh';
    return effort;
  }

  // Pre-compute KV-cache for the static system+tools prefix while idle.
  async warmup(body) {
    if (this.inFlight || !body || !body.model) return false;
    this.inFlight = true;
    try {
      const payload = {
        model: body.model,
        messages: body.messages.concat([{ role: 'user', content: '.' }]),
        temperature: body.temperature,
        max_tokens: 1,
        stream: false
      };
      const eff = this.clampEffort(body.model, body.reasoning_effort);
      if (this.flags.effort && eff) payload.reasoning_effort = eff;
      if (body.tools && body.tools.length) payload.tools = body.tools;
      const r = await fetch(this.base() + '/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(12000)
      });
      return r.ok;
    } catch (e) { return false; }
    finally { this.inFlight = false; }
  }

  // body: OpenAI chat payload (without stream flags). on: {text, reasoning, tool}
  async chat(body, on, signal) {
    if (this.inFlight) throw new Error('Предыдущий запрос к LM Studio ещё выполняется.');
    this.inFlight = true;
    try {
      let effort = this.clampEffort(body.model, body.reasoning_effort);
      for (let attempt = 0; attempt < 6; attempt++) {
        const payload = { model: body.model, messages: body.messages, temperature: body.temperature };
        if (body.max_tokens > 0) payload.max_tokens = body.max_tokens;
        if (this.flags.effort && effort) payload.reasoning_effort = effort;
        if (body.tools && body.tools.length) payload.tools = body.tools;
        payload.stream = true;
        if (this.flags.usage) payload.stream_options = { include_usage: true };
        let res;
        try {
          res = await fetch(this.base() + '/v1/chat/completions', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload), signal
          });
        } catch (e) {
          if (signal && signal.aborted) throw e;
          throw new Error('Нет связи с LM Studio (' + this.base() + '). Запусти сервер в LM Studio → Developer.');
        }
        if (!res.ok) {
          const text = await res.text();
          if (this.flags.usage && /stream_options|include_usage/i.test(text)) { this.flags.usage = false; continue; }
          if (payload.reasoning_effort && /reasoning/i.test(text)) {
            if (effort === 'off') { effort = 'none'; continue; }
            if (/supported settings.*'on'|'off',\s*'on'/i.test(text)) { this.effortCap[body.model] = 'binary'; effort = (effort === 'none' ? 'off' : 'on'); continue; }
            if (effort === 'max') { this.effortCap[body.model] = 'xhigh'; effort = 'xhigh'; continue; }
            if (effort === 'xhigh') { this.effortCap[body.model] = 'high'; effort = 'high'; continue; }
            this.effortCap[body.model] = 'off'; effort = undefined; continue;
          }
          const err = new Error('LM Studio ' + res.status + ': ' + text.slice(0, 600));
          err.context = /context|n_ctx|too long|exceed|overflow/i.test(text);
          throw err;
        }
        return await this.read(res, on);
      }
      throw new Error('LM Studio отклонил запрос.');
    } finally {
      this.inFlight = false;
    }
  }

  async read(res, on) {
    const out = { content: '', reasoning: '', calls: [], finish: null, usage: null, t0: Date.now(), tFirst: 0, tEnd: 0, chars: 0 };
    const first = () => { if (!out.tFirst) out.tFirst = Date.now(); };
    const split = new ThinkSplitter(
      t => { first(); out.content += t; out.chars += t.length; on.text && on.text(t); },
      t => { first(); out.reasoning += t; out.chars += t.length; on.reasoning && on.reasoning(t); }
    );
    const accept = pkt => {
      if (pkt.error) throw new Error(typeof pkt.error === 'string' ? pkt.error : (pkt.error.message || 'Ошибка потока LM Studio'));
      if (pkt.usage) out.usage = pkt.usage;
      const ch = pkt.choices && pkt.choices[0];
      if (!ch) return;
      if (ch.finish_reason) out.finish = ch.finish_reason;
      const d = ch.delta || ch.message || {};
      const r = d.reasoning_content || d.reasoning;
      if (r) { first(); out.reasoning += r; out.chars += r.length; on.reasoning && on.reasoning(r); }
      if (d.content) split.push(d.content);
      if (Array.isArray(d.tool_calls)) {
        d.tool_calls.forEach((tc, i) => {
          first();
          const idx = typeof tc.index === 'number' ? tc.index : i;
          const slot = out.calls[idx] || (out.calls[idx] = { id: '', name: '', args: '' });
          if (tc.id) slot.id = tc.id;
          const fn = tc.function || {};
          if (fn.name && !slot.name) slot.name = fn.name;
          if (fn.arguments) {
            const a = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments);
            slot.args += a; out.chars += a.length;
          }
          on.tool && on.tool(idx, slot.name, slot.args.length);
        });
      }
    };
    const type = res.headers.get('content-type') || '';
    if (!type.includes('event-stream')) {
      accept(await res.json());
    } else {
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, '');
          buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          let pkt;
          try { pkt = JSON.parse(data); } catch (e) { continue; }
          accept(pkt);
        }
      }
    }
    split.flush();
    out.tEnd = Date.now();
    out.calls = out.calls.filter(Boolean);
    // Parse inline zero-schema tool calls (<tc>...</tc> or <tool_call>...</tool_call>).
    if (!out.calls.length && /<(?:tc|tool_call)>/.test(out.content)) {
      const re = /<(tc|tool_call)>\s*([\s\S]*?)\s*<\/\1>/g;
      let m;
      while ((m = re.exec(out.content))) {
        try {
          const j = JSON.parse(m[2]);
          const name = j.n || j.name;
          if (!name) continue;
          const args = j.a || j.arguments || j.parameters || {};
          out.calls.push({ id: '', name, args: typeof args === 'string' ? args : JSON.stringify(args) });
        } catch (e) { /* ignore malformed inline call */ }
      }
      if (out.calls.length) out.content = out.content.replace(re, '').trim();
    }
    out.calls.forEach(c => { if (!c.id) c.id = 'call_' + (++this.callSeq); });
    return out;
  }
}

module.exports = { LMStudio };
