// Tiny Markdown renderer + syntax highlighter (no dependencies).
(function () {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const KW = new Set(('if else for while do return function const let var class new this import from export default async await try catch finally throw switch case break continue ' +
    'def elif lambda pass yield with as in is not and or None True False self print struct enum interface type public private protected static void int string bool ' +
    'using namespace fn mut impl match pub use mod package func go defer select null undefined true false of extends super delete typeof instanceof ' +
    'echo foreach param begin process end where select-object get-childitem').split(' '));

  function highlight(code, lang) {
    lang = (lang || '').toLowerCase();
    if (lang === 'diff') {
      return code.split('\n').map(l => {
        const c = l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : l[0] === '@' ? 'hunk' : '';
        return c ? `<span class="hl-${c}">${esc(l)}</span>` : esc(l);
      }).join('\n');
    }
    const hash = /^(py|python|sh|bash|shell|ps1|powershell|pwsh|yaml|yml|toml|rb|ruby|r|dockerfile|makefile|conf|ini)$/.test(lang);
    const markup = /^(html|xml|svg|vue)$/.test(lang);
    const re = new RegExp([
      markup ? '(<!--[\\s\\S]*?-->)' : hash ? '(#[^\\n]*)' : '(\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)',
      '("(?:[^"\\\\\\n]|\\\\.)*"|\'(?:[^\'\\\\\\n]|\\\\.)*\'|`(?:[^`\\\\]|\\\\.)*`)',
      '(\\b\\d+(?:\\.\\d+)?\\b)',
      markup ? '(<\\/?[\\w-]+|\\/?>)' : '([A-Za-z_$][\\w$-]*)(?=\\s*\\()',
      '([A-Za-z_$][\\w$]*)'
    ].join('|'), 'g');
    let out = '', last = 0, m;
    while ((m = re.exec(code))) {
      out += esc(code.slice(last, m.index));
      const [t, com, str, num, fnOrTag, word] = m;
      if (com) out += `<span class="hl-c">${esc(t)}</span>`;
      else if (str) out += `<span class="hl-s">${esc(t)}</span>`;
      else if (num) out += `<span class="hl-n">${esc(t)}</span>`;
      else if (fnOrTag) out += `<span class="hl-${KW.has(t.toLowerCase()) ? 'k' : 'f'}">${esc(t)}</span>`;
      else if (word && KW.has(word.toLowerCase())) out += `<span class="hl-k">${esc(t)}</span>`;
      else out += esc(t);
      last = m.index + t.length;
      if (t.length === 0) re.lastIndex++;
    }
    return out + esc(code.slice(last));
  }

  function inline(s) {
    const codes = [];
    s = s.replace(/`([^`\n]+)`/g, (m, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
    s = esc(s)
      .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, src) => /^(https?:|data:image\/)/.test(src) ? `<img alt="${alt}" src="${src}">` : m)
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, href) => /^(https?:|mailto:)/.test(href) ? `<a href="${href}" target="_blank" rel="noreferrer">${t}</a>` : `<span class="path">${t}</span>`)
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/__([^_]+)__/g, '<b>$1</b>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<i>$2</i>').replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, '$1<i>$2</i>')
      .replace(/~~([^~]+)~~/g, '<s>$1</s>')
      .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noreferrer">$2</a>');
    return s.replace(/\u0000(\d+)\u0000/g, (m, i) => `<code>${esc(codes[+i])}</code>`);
  }

  function render(src, opts) {
    opts = opts || {};
    const lines = src.replace(/\r\n/g, '\n').split('\n');
    let html = '', i = 0;
    const listStack = [];
    const closeLists = (depth = 0) => { while (listStack.length > depth) html += `</${listStack.pop().tag}>`; };
    while (i < lines.length) {
      let line = lines[i];
      // fenced code
      const fence = /^(\s*)(```+|~~~+)\s*([\w#+.-]*)/.exec(line);
      if (fence) {
        closeLists();
        const marker = fence[2], lang = fence[3];
        const buf = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith(marker)) buf.push(lines[i++]);
        const open = i >= lines.length; // still streaming
        i++;
        const code = buf.join('\n');
        html += `<div class="code${open ? ' open' : ''}"><div class="code-bar"><span>${esc(lang || 'text')}</span><button class="copy" data-copy>копировать</button></div><pre><code>${opts.streaming && open ? esc(code) : highlight(code, lang)}</code></pre></div>`;
        continue;
      }
      if (/^\s*$/.test(line)) { closeLists(); i++; continue; }
      const h = /^(#{1,6})\s+(.*)$/.exec(line);
      if (h) { closeLists(); html += `<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`; i++; continue; }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { closeLists(); html += '<hr>'; i++; continue; }
      if (/^\s*>/.test(line)) {
        closeLists();
        const buf = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ''));
        html += `<blockquote>${render(buf.join('\n'))}</blockquote>`;
        continue;
      }
      // table
      if (/\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
        closeLists();
        const cells = l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
        const head = cells(line);
        i += 2;
        let t = '<div class="table"><table><thead><tr>' + head.map(c => `<th>${inline(c)}</th>`).join('') + '</tr></thead><tbody>';
        while (i < lines.length && /\|/.test(lines[i]) && lines[i].trim()) { t += '<tr>' + cells(lines[i]).map(c => `<td>${inline(c)}</td>`).join('') + '</tr>'; i++; }
        html += t + '</tbody></table></div>';
        continue;
      }
      const li = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
      if (li) {
        const depth = Math.floor(li[1].replace(/\t/g, '  ').length / 2) + 1;
        const tag = /\d/.test(li[2]) ? 'ol' : 'ul';
        if (listStack.length < depth) { while (listStack.length < depth) { html += `<${tag}>`; listStack.push({ tag }); } }
        else { closeLists(depth); if (listStack[depth - 1].tag !== tag) { closeLists(depth - 1); html += `<${tag}>`; listStack.push({ tag }); } }
        let text = li[3];
        const task = /^\[( |x)\]\s+/i.exec(text);
        if (task) text = `<span class="task">${task[1].trim() ? '☑' : '☐'}</span> ` + text.slice(task[0].length);
        html += `<li>${task ? text.replace(/^(<span[^>]*>.<\/span> )(.*)$/, (m, a, b) => a + inline(b)) : inline(text)}</li>`;
        i++;
        continue;
      }
      // paragraph
      closeLists();
      const buf = [line];
      i++;
      while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|\s*```|\s*~~~|\s*>|\s*([-*+]|\d+[.)])\s)/.test(lines[i]) &&
        !(/\|/.test(lines[i]) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1]))) buf.push(lines[i++]);
      html += `<p>${buf.map(inline).join('<br>')}</p>`;
    }
    closeLists();
    return html;
  }

  window.MD = { render, highlight, esc };
})();
