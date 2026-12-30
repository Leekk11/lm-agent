'use strict';
const { clip } = require('./tools');

// Estimate text and image tokens separately. Never stringify multi-MB data URLs for accounting.
function est(value) {
  if (!value) return 0;
  if (typeof value === 'string') {
    // Additional UTF-8 bytes account for Cyrillic and other non-ASCII text.
    return Math.ceil(value.length / 3.5 + (Buffer.byteLength(value) - value.length) / 4);
  }
  if (Array.isArray(value)) return value.reduce((n, item) => n + est(item), 0);
  if (value.type === 'image_url') return 768;
  if (value.type === 'text') return est(value.text);
  if (value.role) return 5 + est(value.content) + est(value.reasoning_content) + est(value.tool_calls);
  return est(JSON.stringify(value));
}

// Reserve most of the window for history, tool calls and generation.
function readBudget(ctx, remaining = ctx) {
  return Math.max(256, Math.floor(Math.min(8192, ctx * .28, remaining * .7)));
}

// Expose big uploads to read() in memory. Preview the beginning, a matching
// passage and the end, while keeping the original accessible for this turn.
function attachmentPreview(source, query, limit) {
  // Resolve explicit line references locally instead of spending a model turn
  // discovering a range the user already gave us.
  const range = /(?:строк[ауеи]|строках|строкам|\blines?)\s*#?\s*(\d+)(?:\s*(?:[-–—]|по|to)\s*(\d+))?/i.exec(query);
  if (range) {
    const lines = source.split('\n');
    const first = Number(range[1]), last = Number(range[2] || range[1]);
    if (first >= 1 && last >= first && last <= lines.length) {
      const selected = lines.slice(first - 1, last).join('\n');
      if (selected.length <= limit) return `[lines ${first}-${last}]\n` + selected;
    }
  }
  const tokens = [...new Set(String(query).toLowerCase().match(/[\p{L}\d_]{4,}/gu) || [])]
    .slice(0, 24);
  const mid = Math.floor(limit * .4);
  const head = Math.floor(limit * .4);
  const tail = limit - mid - head;
  const lower = source.toLowerCase();
  let best = -1, hits = 0;
  for (const word of tokens) {
    const pos = lower.indexOf(word, head);
    if (pos < 0 || pos >= source.length - tail) continue;
    const start = Math.max(head, pos - Math.floor(mid / 3));
    const section = lower.slice(start, start + mid);
    const score = tokens.filter(w => section.includes(w)).length;
    if (score > hits) { best = start; hits = score; }
  }
  const end = '\n[… file ending …]\n' + source.slice(-tail);
  if (best < 0 || best + mid >= source.length - tail) return source.slice(0, head + mid) + end;
  return source.slice(0, head) + '\n[… matching passage …]\n' + source.slice(best, best + mid) + end;
}

function packAttachments(files, query, ctx, pageLimit, store, remaining = ctx) {
  const maxFile = Math.max(256, Math.floor(ctx * 1.15 / Math.max(1, files.length)));
  const pageSize = pageLimit ? Math.min(maxFile, Math.max(160, Math.floor(pageLimit / files.length))) : 0;
  // When the whole file is the task, avoid a preview -> read -> answer round trip.
  const whole = /целиком|полностью|весь (?:файл|текст|код|документ)|все (?:строки|файлы|вложения)|(?:перепиши|переведи|отрефактори) (?:файл|код|текст|документ)|сделай (?:кратк\S* )?(?:обзор|пересказ|выжимку)|резюмируй|\b(?:whole|entire|summari[sz]e|translate the file|rewrite the file|refactor the file)\b/i.test(query)
    && !/(?:не |без ).{0,24}(?:целиком|полностью|весь файл)|\b(?:don't|do not).{0,24}(?:entire|whole)\b/i.test(query);
  const inline = whole && est(files.map(f => f.text)) <= readBudget(ctx, remaining);
  let clipped = false;
  const parts = files.map((f, i) => {
    const name = f.name.replace(/[<>"\r\n]/g, '_');
    if (pageSize && (!inline || f.text.length > Math.min(60000, maxFile)) && f.text.length > pageSize * 1.5) {
      const key = '@file:' + (i + 1);
      const source = f.text.replace(/\r\n/g, '\n');
      store.set(key, source);
      const lines = source.split('\n').length;
      return `<preview name="${name}" path="${key}" lines="${lines}" chars="${source.length}">\n${attachmentPreview(source, query, pageSize)}\n</preview>`;
    }
    const limit = Math.min(60000, maxFile);
    if (f.text.length > limit) clipped = true;
    return `<file name="${name}">\n${clip(f.text, limit)}\n</file>`;
  });
  const guide = store.size ? 'Use these excerpts directly if sufficient. Only for missing data use read(path,find) or read(path,from,to). For full text use one read(path).\n' : '';
  return { text: guide + parts.join('\n\n'), clipped };
}

// A read is a single tool result, even if it spans many short lines. Only keep
// references to rows already returned in this turn's still-visible context.
function readAttachment(source, args, tokens, seen = new Set()) {
  const lines = source.split('\n');
  const from = Math.max(1, Math.floor(Number(args.from) || 1));
  const to = Math.min(lines.length, Math.floor(Number(args.to) || lines.length));
  if (from > to) throw new Error(`Invalid range. File has ${lines.length} lines.`);
  let i = from, count = 0, left = tokens, skipped = 0;
  const parts = [];
  while (i <= to) {
    if (seen.has(i)) { skipped++; i++; continue; }
    const first = i;
    while (i <= to && !seen.has(i)) {
      const cost = est(lines[i - 1] + '\n');
      if (cost > left) break;
      left -= cost;
      seen.add(i++);
      count++;
    }
    if (i === first) {
      if (!count) {
        // A single oversized line must still be readable without skipping its middle.
        const start = lines.slice(0, i - 1).reduce((n, l) => n + l.length + 1, 0);
        return readCharacters(source, start, tokens);
      }
      break;
    }
    parts.push(`[lines ${first}-${i - 1}/${lines.length}]\n` + lines.slice(first - 1, i - 1).join('\n'));
  }
  if (skipped) parts.push('[Other requested lines already in context. Reuse them.]');
  if (i <= to) parts.push(`[more: from=${i} to=${to}]`);
  return {
    text: parts.join('\n'),
    out: count ? `${count} из ${lines.length} строк` : 'Уже в контексте'
  };
}

function readCharacters(source, start, tokens) {
  let length = Math.min(Math.floor(tokens * 3.5), Math.max(0, source.length - start));
  while (length > 1 && est(source.slice(start, start + length)) > tokens) {
    length = Math.floor(length * .9);
  }
  let end = start + length;
  if (end < source.length && /[\uD800-\uDBFF]/.test(source[end - 1])) end--;
  const part = source.slice(start, end);
  const more = end < source.length ? `\n[more: start=${end} of ${source.length}]` : '';
  return { text: part + more, out: `${part.length} символов` };
}

function clean(m) {
  const { role, content, tool_calls, tool_call_id, reasoning_content } = m;
  return { role, content, tool_calls, tool_call_id, reasoning_content };
}

function isRequest(m, i, ms) {
  if (m.role !== 'user' || m._shot || m._result) return false;
  // Older saved sessions used unmarked user messages for inline tool output.
  if (!m._request && i && /<\/(?:tc|tool_call)>\s*$/.test(ms[i-1].content) && /^\[\w+\]:/.test(m.content)) return false;
  return true;
}

function trimShots(ms, keep) {
  let left = keep;
  for (let i = ms.length - 1; i >= 0; i--) {
    const m = ms[i];
    if (!Array.isArray(m.content)) continue;
    const count = m.content.filter(p => p.type === 'image_url').length;
    if (!count) continue;
    if (count > left) {
      let drop = count - left;
      m.content = m.content.filter(p => p.type !== 'image_url' || --drop < 0);
      m.content.push({ type: 'text', text: '[Older images omitted]' });
    }
    left = Math.max(0, left - count);
  }
}

// Trim only at a pressure threshold. Keep the current user request and complete
// assistant/tool pairs. Do not spend another model call summarizing a full window.
function fit(ms, budget, force = false) {
  const before = est(ms);
  if (!force && before <= budget) return false;
  const target = Math.min(Math.floor(budget * .86), force ? Math.floor(before * .7) : budget);
  const starts = ms.map((m, i) => isRequest(m, i, ms) ? i : -1).filter(i => i >= 0);
  const last = starts.at(-1);
  if (last == null) return false;
  let left = before;
  let cut = 0;
  for (const i of starts.slice(1)) {
    if (left <= target) break;
    left -= est(ms.slice(cut, i));
    cut = i;
  }
  if (cut) {
    // Preserve a small hand-off for follow-up questions if the whole prior turn no longer fits.
    const prev = ms[cut - 1];
    const user = ms[starts[starts.indexOf(cut)-1]];
    const prompt = typeof user.content === 'string' ? user.content : user.content?.[0]?.text;
    const brief = prev.role === 'assistant' && typeof prev.content === 'string' && prev.content && prompt
      ? [{ role: 'user', content: clip(prompt, 320) }, { role: 'assistant', content: clip(prev.content, 900) }] : [];
    ms.splice(0, cut, ...(est(brief) + left < budget && est(brief) < before - left ? brief : []));
  }
  if (est(ms) > target) {
    const request = ms.findLastIndex(isRequest);
    if (request > 0) ms.splice(0, request);
    trimShots(ms, 1);
    let cost = est(ms);
    for (let i = 1; i < ms.length && cost > target; i++) {
      const m = ms[i], old = est(m);
      delete m.reasoning_content;
      if ((m.role === 'tool' || m._result) && typeof m.content === 'string') {
        m.content = clip(m.content, i === ms.length - 1 ? Math.max(300, Math.floor(target * .7)) : 540);
      }
      cost -= old - est(m);
    }
    // A group starts at the assistant call and ends before the next assistant.
    while (cost > target) {
      const next = ms.findIndex((m, i) => i > 1 && m.role === 'assistant');
      if (next < 0) break;
      cost -= est(ms.splice(1, next - 1));
    }
    if (cost > target && ms[1]?.role === 'assistant') {
      const m = ms[1];
      for (const tc of m.tool_calls || []) {
        if (tc.function.arguments.length > 420) tc.function.arguments = '{"omitted":"large arguments, see result"}';
      }
      if (typeof m.content === 'string' && m.content.length > 600 && /<(tc|tool_call)>/.test(m.content)) {
        m.content = '[Large call omitted. Use the actual tool result below.]';
      }
    }
  }
  return est(ms) < before;
}

function metrics(r, estimate) {
  const u = r.usage || {};
  const completion = u.completion_tokens ?? Math.max(1, Math.round(r.chars / 3.6));
  const prompt = u.prompt_tokens ?? estimate;
  const ttft = (r.tFirst || r.tEnd) - r.t0;
  const cached = r.cachedTokens ?? null;
  const elapsed = r.tEnd - r.tFirst;
  // A full prompt divided by TTFT overstates prefill throughput when the cache is warm.
  const ppTps = r.stats?.prompt_tokens_per_second ??
    (typeof cached === 'number' && ttft > 0 && cached <= prompt ? (prompt - cached) * 1000 / ttft : null);
  const tps = r.stats?.tokens_per_second ?? (completion > 1 && elapsed > 0 ? (completion - 1) * 1000 / elapsed : null);
  return { prompt, completion, cached, ttft, ppTps, tps };
}

module.exports = { packAttachments, readAttachment, readCharacters, readBudget, est, clean, isRequest, trimShots, fit, metrics };
