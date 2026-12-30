/* LM Agent UI */
(() => {
  const $ = id => document.getElementById(id);
  const esc = MD.esc;
  const params = new URLSearchParams(location.search);
  const TOKEN = params.get('t') || sessionStorage.getItem('lm-token') || '';
  if (TOKEN) { sessionStorage.setItem('lm-token', TOKEN); history.replaceState(null, '', '/'); }

  const api = async (path, body, signal) => {
    const r = await fetch('/api/' + path, { signal, method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-token': TOKEN }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  };

  const S = { config: {}, models: [], overhead: {}, session: null, busy: false, ctx: null, online: null, artifacts: {}, artOrder: [], artCur: null, artCode: false, queue: [], images: [], files: [], history: JSON.parse(localStorage.getItem('lm-hist') || '[]'), histIdx: -1 };
  const log = $('log'), scroller = $('scroll');

  // ───────────────────────── helpers
  const fmt = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n));
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const toast = msg => { const t = $('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 1800); };
  const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
  let stick = true;
  scroller.addEventListener('scroll', () => { stick = nearBottom(); $('top').classList.toggle('scrolled', scroller.scrollTop > 4); });
  const follow = () => { if (stick) scroller.scrollTop = scroller.scrollHeight; };
  const add = node => { log.appendChild(node); follow(); return node; };
  const ago = t => { const s = (Date.now() - t) / 1000; return s < 60 ? 'только что' : s < 3600 ? Math.floor(s / 60) + ' мин назад' : s < 86400 ? Math.floor(s / 3600) + ' ч назад' : new Date(t).toLocaleDateString('ru'); };
  const shortPath = p => { if (!p) return ''; const h = S.home; return h && p.toLowerCase().startsWith(h.toLowerCase()) ? '~' + p.slice(h.length) : p; };

  // ───────────────────────── rendering of transcript items
  function welcome() {
    const w = el('div', 'welcome');
    w.innerHTML = `<h1><span class="star">✻</span>Добро пожаловать в LM Agent</h1>
      <div class="row">/help — команды · Shift+Tab — режим · Esc — прервать</div>
      <div class="row">cwd: <b>${esc(S.config.cwd || '')}</b></div>`;
    const tips = el('div', 'tips');
    tips.innerHTML = `<div class="h">С чего начать:</div><ol>
      <li>Попроси сделать страницу, игру или схему — она откроется как артефакт справа</li>
      <li>Агент читает и правит файлы в рабочей папке, запускает команды PowerShell</li>
      <li>Включи <code>/tools computer</code>, чтобы агент видел экран и управлял мышью (нужна vision-модель)</li>
      <li><code>/search запрос</code> — поиск со ссылками без ожидания модели</li></ol>`;
    return [w, tips];
  }

  function userNode(text, images, files) {
    const m = el('div', 'msg user');
    m.innerHTML = `<span class="gut">&gt;</span><div class="body"></div>`;
    m.querySelector('.body').textContent = text || '';
    if (files && files.length) {
      const box = el('div', 'files');
      files.forEach(f => box.appendChild(el('span', 'fpill', `📄 ${esc(f.name)}${f.size ? ' · ' + fmtBytes(f.size) : ''}`)));
      m.querySelector('.body').appendChild(box);
    }
    if (images && images.length) {
      const box = el('div', 'imgs');
      images.forEach(src => { const i = el('img'); i.src = src; box.appendChild(i); });
      m.querySelector('.body').appendChild(box);
    } else if (typeof images === 'number' && images) {
      m.querySelector('.body').appendChild(el('div', 'note', `[${images} изобр.]`));
    }
    return m;
  }
  const fmtBytes = n => n >= 1024 ? (n / 1024).toFixed(1) + ' КБ' : n + ' Б';
  function textNode(text) {
    const m = el('div', 'msg asst');
    m.innerHTML = `<span class="gut">●</span><div class="body"><div class="md"></div></div>`;
    m.querySelector('.md').innerHTML = MD.render(text || '');
    return m;
  }
  function thinkNode(text, live) {
    const m = el('div', 'msg think' + (live ? ' live' : ''));
    const tok = text ? Math.max(1, Math.round(text.length / 3.6)) : 0;
    m.innerHTML = `<span class="gut">✻</span><div class="body"><details><summary>${live ? 'Размышляю…' : `Размышление${tok ? ' · ~' + fmt(tok) + ' ток.' : ''}`}</summary><pre></pre></details></div>`;
    m.querySelector('pre').textContent = text || '';
    return m;
  }
  function noteNode(text, cls) {
    const m = el('div', 'msg ' + (cls || 'note'));
    m.innerHTML = `<span class="gut">${cls === 'error' ? '●' : '⎿'}</span><div class="body"></div>`;
    m.querySelector('.body').textContent = text;
    return m;
  }
  function summaryNode(it) {
    const m = el('div', 'summary');
    m.innerHTML = `<b>✻ Контекст сжат</b> · ${fmt(it.before)} → ${fmt(it.after)} ток.<div class="md"></div>`;
    m.querySelector('.md').innerHTML = MD.render(it.text || '');
    return m;
  }
  function diffHtml(d) {
    if (!d || !d.lines || !d.lines.length) return '';
    return '<div class="diff">' + d.lines.map(r => r.t === '…' ? '<div class="gap">⋯</div>' :
      `<div class="ln ${r.t === '+' ? 'add' : r.t === '-' ? 'del' : 'ctx'}"><span class="no">${r.n}</span><span class="sg">${r.t === ' ' ? '' : r.t === '-' ? '−' : '+'}</span><span class="tx">${esc(r.l)}</span></div>`).join('') + '</div>';
  }
  function toolNode(it) {
    const m = el('div', 'tool run');
    m.dataset.id = it.id;
    const [name, arg] = it.label || [it.name, ''];
    m.innerHTML = `<div class="head"><span class="gut">●</span><div><span class="name">${esc(name)}</span><span class="arg">(${esc(arg || '')})</span></div></div><div class="res" hidden><span class="elbow">⎿</span><div class="out"></div></div>`;
    return m;
  }
  function finishTool(m, it) {
    m.classList.remove('run', 'wait');
    m.classList.add(it.ok ? 'ok' : 'err');
    const res = m.querySelector('.res'), out = m.querySelector('.out');
    res.hidden = false;
    out.innerHTML = '';
    const text = String(it.out || '');
    if (it.artifact) {
      out.appendChild(artCard(it.artifact));
    } else {
      const lines = text.split('\n');
      const pre = el('pre');
      pre.textContent = text || (it.ok ? 'готово' : 'ошибка');
      out.appendChild(pre);
      if (lines.length > 4 || text.length > 400) {
        const more = el('button', 'more', `… +${Math.max(0, lines.length - 4)} строк (развернуть)`);
        more.onclick = () => { const f = pre.classList.toggle('full'); more.textContent = f ? 'свернуть' : `… +${Math.max(0, lines.length - 4)} строк (развернуть)`; };
        out.appendChild(more);
      }
    }
    if (it.sources?.length) {
      const list = el('div', 'sources');
      it.sources.forEach((s, i) => {
        if (!/^https?:\/\//i.test(s.url)) return;
        const link = el('a', 'source');
        link.href = s.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
        link.append(el('small', '', esc(`${i+1} · ${s.host} · ${s.provider}${s.date ? ' · ' + s.date : ''}`)));
        link.append(el('strong', '', esc(s.title)));
        if (s.snippet) link.append(el('span', '', esc(s.snippet)));
        list.append(link);
      });
      out.append(list);
    }
    if (it.diff) out.insertAdjacentHTML('beforeend', diffHtml(it.diff));
    const shots = it.images && it.images.length ? it.images : (it.image ? [it.image] : []);
    if (shots.length) {
      const strip = el('div', 'shots');
      shots.forEach(src => { const img = el('img', 'shot'); img.src = src; img.onclick = () => lightbox(src); strip.appendChild(img); });
      out.appendChild(strip);
    }
  }
  function artCard(a) {
    const c = el('div', 'artcard');
    const icon = { html: '◰', svg: '◇', markdown: '¶', code: '‹›' }[a.type] || '▣';
    c.innerHTML = `<div class="ai">${icon}</div><div><div class="at"></div><div class="as">${esc(a.type)}${a.lang ? ' · ' + esc(a.lang) : ''} · v${a.version} · открыть</div></div>`;
    c.querySelector('.at').textContent = a.title;
    c.onclick = () => openArtifact(a.id);
    return c;
  }

  function renderItem(it) {
    switch (it.t) {
      case 'sandbox': {
        const node = el('article','team-chat');
        const head = el('b'), meta = el('small'), body = el('div');
        head.textContent = it.member;
        meta.textContent = 'Раунд ' + it.round + ' · ' + it.phase;
        body.textContent = it.text;
        node.append(head,meta,body);
        return add(node);
      }
      case 'user': return add(userNode(it.text, it.images, it.files));
      case 'text': return add(textNode(it.text));
      case 'think': return add(thinkNode(it.text));
      case 'tool': { const n = add(toolNode(it)); finishTool(n, it); return n; }
      case 'note': return add(noteNode(it.text));
      case 'error': return add(noteNode(it.text, 'error'));
      case 'summary': return add(summaryNode(it));
    }
  }

  function renderSession(sess) {
    S.session = sess;
    S.last = null; updateStats();
    log.innerHTML = '';
    cur = { text: null, think: null };
    if (!sess.ui.length) welcome().forEach(n => log.appendChild(n));
    stick = true;
    stick = false;
    sess.ui.forEach(renderItem);
    stick = true;
    S.artifacts = sess.artifacts || {};
    S.artOrder = Object.keys(S.artifacts);
    S.artCur = null;
    closePanel();
    updateArtButton();
    requestAnimationFrame(() => { scroller.scrollTop = scroller.scrollHeight; });
  }

  // ───────────────────────── live streaming state
  let cur = { text: null, think: null };
  let drawTimer;
  function scheduleRender() {
    if (drawTimer) return;
    drawTimer = setTimeout(() => {
      drawTimer = null;
      if (cur.text) cur.text.node.querySelector('.md').innerHTML = MD.render(cur.text.buf, { streaming: true });
      if (cur.think) cur.think.node.querySelector('pre').textContent = cur.think.buf.slice(-6000);
      follow();
    }, cur.text?.buf.length > 5000 ? 140 : 55);
  }
  function closeBlocks() {
    clearTimeout(drawTimer); drawTimer = null;
    if (cur.text) { cur.text.node.classList.remove('streaming'); cur.text.node.querySelector('.md').innerHTML = MD.render(cur.text.buf); }
    if (cur.think) {
      const n = cur.think.node;
      n.querySelector('pre').textContent = cur.think.buf;
      const tok = Math.max(1, Math.round(cur.think.buf.length / 3.6));
      n.classList.remove('live');
      n.querySelector('summary').textContent = `Размышление · ~${fmt(tok)} ток. · ${((Date.now() - cur.think.t0) / 1000).toFixed(1)}с`;
    }
    cur = { text: null, think: null };
  }

  // ───────────────────────── spinner
  const GLYPHS = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];
  const VERBS = ['Размышляю', 'Колдую', 'Соображаю', 'Шуршу', 'Вычисляю', 'Мастерю', 'Химичу', 'Кумекаю', 'Варю', 'Плету', 'Настраиваю', 'Творю', 'Прикидываю', 'Ворожу'];
  const sp = { t0: 0, step: 0, stepStart: 0, timer: 0, gi: 0, phase: '', tokens: 0, verb: '' };
  function spinStart() {
    sp.step = 0;
    sp.t0 = Date.now(); sp.tokens = 0; sp.verb = VERBS[Math.floor(Math.random() * VERBS.length)];
    sp.phase = sp.verb + '…';
    $('spinner').hidden = false;
    clearInterval(sp.timer);
    sp.timer = setInterval(spinTick, 110);
    spinTick();
  }
  function spinTick() {
    sp.gi = (sp.gi + 1) % GLYPHS.length;
    $('sp-glyph').textContent = GLYPHS[sp.gi];
    $('sp-verb').textContent = sp.phase;
    const now = Date.now(), total = Math.floor((now - sp.t0) / 1000);
    const elapsed = sp.step ? `шаг ${sp.step} · ${Math.floor((now - sp.stepStart) / 1000)} с` : `${total} с`;
    const extra = sp.step > 1 ? ` · всего ${total} с` : '';
    $('sp-meta').textContent = `(${elapsed}${extra}${sp.tokens ? ' · ↓ ' + fmt(sp.tokens) + ' ток.' : ''} · esc — прервать)`;
  }
  function spinStop() { clearInterval(sp.timer); $('spinner').hidden = true; }
  const phase = p => { sp.phase = p; };

  // ───────────────────────── events
  let es;
  function connect() {
    es = new EventSource('/api/events?t=' + encodeURIComponent(TOKEN));
    const on = (type, fn) => es.addEventListener(type, e => fn(JSON.parse(e.data)));
    on('hello', st => {
      S.config = st.config; S.models = st.models; S.overhead = st.overhead; S.ctx = st.ctx; S.home = st.home;
      renderSession(st.session);
      setBusy(st.busy);
      if (st.approval) showApprove(st.approval);
      updateHeader(); updateHints(); renderModels();
      if (!S.models.length) api('models').catch(() => {});
    });
    on('config', d => { S.config = d.config; if (d.overhead) S.overhead = d.overhead; if ('ctx' in d) S.ctx = d.ctx; updateHeader(); updateHints(); if (!$('settings').hidden) renderSettings(); });
    on('models', d => { S.models = d.models; S.config.model = d.model; S.online = d.online; if ('ctx' in d) S.ctx = d.ctx; if (d.overhead) S.overhead = d.overhead; renderModels(); updateHeader(); updateHints(); if (!$('settings').hidden) renderSettings(); });
    on('session', sess => { renderSession(sess); });
    on('busy', d => { setBusy(d.busy); if (!d.busy && d.session) { if (d.overhead) S.overhead = d.overhead; S.ctx = d.session.ctx; if (S.last) S.last.last = d.session.stats.last; updateStats(); } });
    on('step', d => {
      closeBlocks();
      sp.step = d.step; sp.stepStart = Date.now(); sp.tokens = 0;
      const delta = d.addedEst > 0 ? ` · результаты ≈${fmt(d.addedEst)} ток.` : '';
      phase(`Жду модель · контекст ≈${fmt(d.promptEst)} ток.${delta}…`);
    });
    on('think', d => {
      if (!cur.think) { cur.think = { buf: '', node: add(thinkNode('', true)), t0: Date.now() }; }
      cur.think.buf += d.d; sp.tokens += d.d.length / 3.6; phase('Размышляю…'); scheduleRender();
    });
    on('text', d => {
      if (cur.think) {
        const t = cur.think; cur.think = null;
        const tok = Math.max(1, Math.round(t.buf.length / 3.6));
        t.node.classList.remove('live'); t.node.querySelector('pre').textContent = t.buf;
        t.node.querySelector('summary').textContent = `Размышление · ~${fmt(tok)} ток. · ${((Date.now() - t.t0) / 1000).toFixed(1)}с`;
      }
      if (!cur.text) { const n = add(textNode('')); n.classList.add('streaming'); cur.text = { buf: '', node: n }; }
      cur.text.buf += d.d; sp.tokens += d.d.length / 3.6; phase('Пишу…'); scheduleRender();
    });
    on('toolgen', d => { phase(`Готовлю ${toolTitle(d.name)}… ${d.n > 200 ? fmt(d.n) + ' симв.' : ''}`); sp.tokens += 0; });
    on('tool', it => { closeBlocks(); add(toolNode(it)); phase(`${it.label ? it.label[0] : it.name}…`); });
    on('tool_out', d => {
      const m = log.querySelector(`.tool[data-id="${CSS.escape(d.id)}"]`);
      if (!m) return;
      const res = m.querySelector('.res'); res.hidden = false;
      let pre = res.querySelector('pre');
      if (!pre) { pre = el('pre'); res.querySelector('.out').appendChild(pre); }
      pre.textContent = (pre.textContent.slice(-3000) + d.d.slice(-3000)).split('\n').slice(-5).join('\n');
      follow();
    });
    on('tool_end', it => { const m = log.querySelector(`.tool[data-id="${CSS.escape(it.id)}"]`); if (m) finishTool(m, it); hideApprove(it.id); follow(); phase(sp.verb + '…'); });
    on('approve', showApprove);
    on('artifact', a => { S.artifacts[a.id] = a; if (!S.artOrder.includes(a.id)) S.artOrder.push(a.id); updateArtButton(); openArtifact(a.id); });
    on('usage', u => {
      S.ctx = u.ctx || S.ctx; S.last = u;
      sp.tokens = 0;
      updateStats();
    });
    on('item', it => {
      closeBlocks();
      renderItem(it);
      if (S.config.mode === 'sandbox' && log.childElementCount > 800) {
        while (log.childElementCount > 700) log.firstElementChild.remove();
      }
    });
    on('status', d => phase(d.text));
    es.onerror = () => { $('led').className = 'led off'; };
    es.onopen = () => { if (S.online !== false) $('led').className = 'led on'; };
  }
  const toolTitle = n => ({ sh: 'команду', write: 'файл', edit: 'правку', artifact: 'артефакт', read: 'чтение', computer: 'действие', blender: 'Blender', web_search: 'поиск', fetch: 'запрос', subagent: 'субагента' }[n] || n || 'инструмент');

  function setBusy(b) {
    const was = S.busy;
    S.busy = b;
    $('force-stop').hidden = !b;
    $('btn-sandbox').disabled = b;
    document.getElementById('app').classList.toggle('busy', b);
    if (b && !was) spinStart();
    if (!b) {
      spinStop(); closeBlocks();
      $('approve').hidden = true; appr = null;
      if (S.queue.length) { const q = S.queue.shift(); renderQueue(); setTimeout(() => submit(q.text, q.images, q.files), 150); }
    }
  }

  function updateStats() {
    const u = S.last;
    const parts = [];
    if (u) {
      if (u.tps != null) parts.push(`<b>${u.tps.toFixed(1)}</b> ток/с`);
      const cacheStr = (typeof u.cached === 'number' && u.cached >= 0 && u.cached <= u.prompt && u.prompt > 0)
        ? ` · кэш ${Math.round(u.cached / u.prompt * 100)}% · ввод ${fmt(u.prompt - u.cached)} ток.` : '';
      parts.push(`TTFT ${(u.ttft / 1000).toFixed(1)}с${u.ppTps ? ' · pp ' + fmt(u.ppTps) + '/с' : ''}${cacheStr}`);
      parts.push(`ctx <b>${fmt(u.last)}</b>${S.ctx ? '/' + fmt(S.ctx) : ''}`);
    } else if (S.overhead.system != null) {
      parts.push(`базовый промпт ≈ <b>${fmt(S.overhead.system + S.overhead.tools)}</b> ток.`);
    }
    $('stats').innerHTML = parts.join(' · ');
    const pct = u && S.ctx ? Math.min(1, u.last / S.ctx) : 0;
    const bar = $('ctx-bar');
    bar.style.width = (pct * 100).toFixed(1) + '%';
    bar.style.background = pct > .8 ? 'var(--red)' : pct > .55 ? 'var(--yellow)' : 'var(--green)';
    $('ctx').title = u && S.ctx ? `Контекст: ${Math.round(pct * 100)}% (${u.last} из ${S.ctx})` : 'Контекст';
  }

  // ───────────────────────── header / hints / models
  function updateHeader() {
    $('cwd-text').textContent = shortPath(S.config.cwd) || '~';
    $('cwd-text').parentElement.title = (S.config.cwd || '') + '\nКлик — сменить папку';
    $('model-text').textContent = S.config.model || 'выбери модель';
    $('led').className = 'led ' + (S.online === false ? 'off' : S.models.length ? 'on' : '');
  }
  const MODES = { sandbox: ['Sandbox','hot'], ask: ['? спрашивать разрешение', ''], edits: ['⏵⏵ авто-правки файлов', 'hot'], auto: ['⏵⏵⏵ полный автопилот', 'danger'] };
  const PRESETS = ['auto', 'chat', 'code', 'desktop', 'custom'];
  const PRESET_LABEL = { auto: '⚡ авто-набор', chat: '💬 чат (0т)', code: '⌨ код', desktop: '🖱 экран', custom: '⚙ всё' };
  const THINK_LEVELS = ['auto', 'off', 'on', 'low', 'medium', 'high', 'xhigh', 'max'];
  const THINK_LABEL = { auto: 'авто', off: 'выкл', none: 'выкл', on: 'вкл', minimal: 'min', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
  const activeModel = () => S.models.find(x => x.id === S.config.model) || null;
  function allowedThinkLevels() {
    const m = activeModel();
    if (Array.isArray(m?.efforts)) return m.efforts.length ? m.efforts.slice() : [];
    return THINK_LEVELS.slice();
  }
  function thinkVal(v) {
    const allowed = allowedThinkLevels();
    if (!allowed.length) return 'off';
    const raw = (v === true || v === 'вкл') ? 'on' : (!v || v === 'выкл') ? 'off' : String(v).toLowerCase();
    if (allowed.includes(raw)) return raw;
    if (raw === 'off' || raw === 'none') {
      if (allowed.includes('off')) return 'off';
      if (allowed.includes('none')) return 'none';
      return allowed.includes('minimal') ? 'minimal' : allowed.includes('low') ? 'low' : allowed[0];
    }
    if (raw === 'on' || raw === 'auto') {
      for (const c of ['medium', 'low', 'high', 'on']) if (allowed.includes(c)) return c;
      return allowed[0];
    }
    const ladder = ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'on'];
    const idx = ladder.indexOf(raw);
    if (idx >= 0) {
      for (let i = idx; i < ladder.length; i++) if (allowed.includes(ladder[i])) return ladder[i];
      for (let i = idx - 1; i >= 0; i--) if (allowed.includes(ladder[i])) return ladder[i];
    }
    return allowed[0];
  }
  function setThink(lvl) {
    const allowed = allowedThinkLevels();
    if (!allowed.length) { toast('Эта модель не поддерживает размышления'); return; }
    const v = thinkVal(lvl);
    S.config.thinking = v; updateHints(); setConfig({ thinking: v });
  }
  function cycleThink() {
    const allowed = allowedThinkLevels();
    if (!allowed.length) { toast('Эта модель не поддерживает размышления'); return; }
    const cur = thinkVal(S.config.thinking);
    const idx = allowed.indexOf(cur);
    setThink(allowed[(idx + 1) % allowed.length]);
  }
  function cyclePreset() {
    const cur = S.config.toolPreset || 'auto';
    const next = PRESETS[(PRESETS.indexOf(cur) + 1) % PRESETS.length];
    S.config.toolPreset = next; updateHints(); setConfig({ toolPreset: next });
    toast('Инструменты: ' + PRESET_LABEL[next]);
  }
  function updateHints() {
    const [t, c] = MODES[S.config.mode] || MODES.ask;
    $('mode').textContent = t; $('mode').className = 'mode ' + c;
    const team = S.config.mode === 'sandbox';
    $('btn-sandbox').classList.toggle('active',team);
    if (team) {
      const cfg = S.config.sandbox;
      $('mode').textContent = 'Sandbox ×' + cfg.count;
      $('preset').textContent = (cfg.scope === 'folder' ? 'Папка' : cfg.scope === 'full' ? '⚠ Полный доступ' : 'Весь ПК') + (cfg.internet ? ' + веб' : ' · офлайн');
      $('preset').className = 'mode ' + (cfg.scope !== 'folder' ? 'danger' : 'hot');
      $('think').textContent = cfg.effort + ' · до ' + cfg.rounds;
      $('think').title = 'Изменить параметры команды';
      $('think').className = 'mode hot';
      updateStats();
      return;
    }
    const pr = S.config.toolPreset || 'auto';
    $('preset').textContent = PRESET_LABEL[pr] || PRESET_LABEL.auto;
    $('preset').className = 'mode' + (pr === 'chat' || pr === 'auto' ? ' hot' : '');
    const allowed = allowedThinkLevels();
    const modelEff = activeModel()?.efforts;
    if (!allowed.length) {
      $('think').textContent = '✻ размышления: нет';
      $('think').title = 'Текущая модель не поддерживает размышления';
      $('think').className = 'mode';
    } else {
      const th = thinkVal(S.config.thinking);
      $('think').textContent = '✻ размышления: ' + (THINK_LABEL[th] || th);
      $('think').title = Array.isArray(modelEff)
        ? 'Уровни этой модели: ' + allowed.join(' · ') + ' (клик — переключить)'
        : 'Уровень размышлений (клик — переключить; уточнится по ответу модели)';
      $('think').className = 'mode' + (th === 'off' || th === 'none' ? '' : (th === 'xhigh' || th === 'max') ? ' max' : ' hot');
    }
    updateStats();
  }
  const setConfig = patch => api('config', patch).catch(async e => {
    toast(e.message);
    const st = await api('state');
    S.config = st.config; S.ctx = st.ctx;
    updateHeader(); updateHints(); renderModels();
    if (!$('settings').hidden) renderSettings();
  });
  function cycleMode() {
    if (S.busy && S.config.mode === 'sandbox') return;
    const order = ['ask', 'edits', 'auto', 'sandbox'];
    const next = order[(order.indexOf(S.config.mode) + 1) % order.length];
    if (next === 'sandbox') return openTeam();
    S.config.mode = next; updateHints(); setConfig({ mode: next });
  }
  $('mode').onclick = cycleMode;
  $('preset').onclick = () => S.config.mode === 'sandbox' ? openTeam() : cyclePreset();
  $('think').onclick = () => S.config.mode === 'sandbox' ? openTeam() : cycleThink();

  const teamDialog = $('team-dialog');
  for (let i=2;i<=8;i++) $('team-count').add(new Option(String(i),String(i)));
  function teamFields() {
    [...$('team-list').children].forEach((row,i)=>row.hidden = i >= +$('team-count').value);
    $('team-explain').textContent = $('team-effort').value === 'persistent'
      ? 'Короткие шаги low. После согласия всех участников идут две проверки. При правке цикл начинается заново. Стоп или Esc прерывает работу.'
      : 'Раунд — по одному ходу каждого участника. Команда останавливается по общему согласию или по лимиту.';
  }
  function openTeam() {
    if (S.busy) return toast('Сначала останови текущую задачу');
    const cfg = S.config.sandbox;
    if (!cfg) return toast('Дождись подключения к серверу');
    $('team-count').value = cfg.count;
    $('team-effort').value = cfg.effort;
    $('team-rounds').value = cfg.rounds;
    $('team-prompt').value = cfg.prompt;
    $('team-dir').value = S.config.cwd;
    $('team-scope').value = cfg.scope;
    $('team-web').disabled = false;
    $('team-web').checked = cfg.internet;
    showRisk();
    $('team-slots').checked = cfg.slots;
    $('team-error').textContent = '';
    $('team-leave').hidden = S.config.mode !== 'sandbox';
    $('team-list').replaceChildren();
    for(let i=0;i<8;i++) {
      const row = el('div'), tag = 'A' + (i+1);
      row.textContent = tag;
      for(const field of ['name','role']) {
        const box = el('input');
        box.placeholder = field === 'name' ? 'Имя' : 'Роль (необязательно)';
        box.maxLength = field === 'name' ? 48 : 500;
        box.setAttribute('aria-label',tag+' '+box.placeholder);
        box.value = cfg.agents[i]?.[field] || '';
        row.append(box);
      }
      $('team-list').append(row);
    }
    teamFields();
    teamDialog.showModal();
  }
  $('team-effort').onchange = () => {
    $('team-rounds').value = $('team-effort').value === 'persistent' ? 10000 : 12;
    teamFields();
  };
  $('team-count').onchange = teamFields;
  $('btn-sandbox').onclick = openTeam;
  $('team-close').onclick = () => teamDialog.close();
  $('team-leave').onclick = () => { teamDialog.close(); setConfig({mode:'ask'}); };
  let savedWeb;
  function showRisk() {
    const full = $('team-scope').value === 'full';
    $('team-risk').hidden = !full;
    $('team-confirm').checked = false;
    $('team-confirm').required = full;
    const web = $('team-web');
    if (full) { savedWeb = web.checked; web.checked = true; }
    else if (web.disabled) web.checked = savedWeb;
    web.disabled = full;
  }
  $('team-scope').onchange = showRisk;
  const picker = $('dir-dialog');
  let preview, browse;
  async function listDir(path) {
    browse?.abort();
    const ac = browse = new AbortController();
    $('dir-error').textContent = 'Загрузка…';
    $('dir-list').replaceChildren();
    $('dir-path').value = path;
    $('dir-choose').disabled = $('dir-up').disabled = true;
    try {
      const r = await api('pick-folder',{path},AbortSignal.any([ac.signal,AbortSignal.timeout(8000)]));
      if (ac.signal.aborted) return;
      $('dir-path').value = r.cwd;
      $('dir-up').onclick = () => listDir(r.parent);
      $('dir-up').disabled = r.parent === r.cwd;
      $('dir-choose').disabled = false;
      $('dir-error').textContent = '';
      for (const f of r.folders) {
        const button = el('button');
        button.type = 'button';
        button.textContent = '▸ ' + f.name;
        button.onclick = () => listDir(f.path);
        $('dir-list').append(button);
      }
      if (!r.folders.length) $('dir-list').textContent = 'Нет вложенных папок';
      $('dir-list').scrollTop = 0;
    } catch (e) { if (!ac.signal.aborted) $('dir-error').textContent = e.message; }
  }
  function chooseFolder(team) {
    if (picker.open || S.busy) return;
    preview = team;
    picker.showModal();
    listDir(team && $('team-dir').value || S.config.cwd);
  }
  picker.onclose = () => browse?.abort();
  $('dir-cancel').onclick = () => picker.close();
  $('dir-form').onsubmit = e => { e.preventDefault(); listDir($('dir-path').value.trim()); };
  $('dir-choose').onclick = async () => {
    const cwd = $('dir-path').value.trim();
    try {
      if (preview) $('team-dir').value = cwd;
      else await api('config',{cwd});
      picker.close();
    } catch (e) { $('dir-error').textContent = e.message; }
  };
  $('team-pick').onclick = () => chooseFolder(true);
  $('team-form').onsubmit = async e => {
    e.preventDefault();
    const count = +$('team-count').value;
    const agents = [...$('team-list').children].slice(0,count).map(row=>{
      const [name,role] = row.querySelectorAll('input');
      return {name:name.value,role:role.value};
    });
    try {
      $('team-error').textContent = '';
      $('team-save').textContent = 'Сохраняю…';
      $('team-save').disabled = true;
      const sandbox = {count,agents,prompt:$('team-prompt').value,effort:$('team-effort').value,
        rounds:+$('team-rounds').value,scope:$('team-scope').value,
        internet:$('team-web').checked, slots:$('team-slots').checked};
      await api('config',{mode:'sandbox',cwd:$('team-dir').value.trim(),sandbox,confirmFull:$('team-confirm').checked},AbortSignal.timeout(10000));
      toast('Sandbox применён');
      teamDialog.close();
      input.focus();
    } catch(e) { $('team-error').textContent = e.message; }
    finally { $('team-save').disabled = false; $('team-save').textContent = 'Применить Sandbox'; }
  };
  function forceStop() {
    S.queue.length = 0;
    renderQueue();
    phase('Прерываю…');
    api('stop',{}).catch(e=>toast(e.message));
  }
  $('force-stop').onclick = forceStop;

  function renderModels() {
    const menu = $('model-menu');
    if (!S.models.length) {
      menu.innerHTML = `<div class="foot">${S.online === false ? 'LM Studio недоступен. Запусти сервер (Developer → Start Server).' : 'Модели не найдены'}</div>`;
      return;
    }
    menu.innerHTML = S.models.map(m => `<button class="item${m.id === S.config.model ? ' sel' : ''}" data-id="${esc(m.id)}">
      <span class="name">${esc(m.id)}</span>${m.loaded ? '<span class="tag l">загружена</span>' : ''}${m.quant ? `<span class="tag">${esc(m.quant)}</span>` : ''}${m.moe ? '<span class="tag">MoE</span>' : ''}${m.vision ? '<span class="tag v">vision</span>' : ''}${m.tools ? '<span class="tag">tools</span>' : ''}${m.ctx ? `<span class="tag">${fmt(m.ctx)}</span>` : ''}</button>`).join('') +
      `<div class="foot">Незагруженная модель загрузится при первом запросе</div>`;
    menu.querySelectorAll('.item').forEach(b => b.onclick = () => { S.config.model = b.dataset.id; menu.hidden = true; updateHeader(); updateHints(); setConfig({ model: b.dataset.id }); toast('Модель: ' + b.dataset.id); });
  }
  $('btn-model').onclick = e => { e.stopPropagation(); const m = $('model-menu'); m.hidden = !m.hidden; if (!m.hidden) api('models').catch(() => {}); };
  document.addEventListener('click', e => { if (!e.target.closest('.model-wrap')) $('model-menu').hidden = true; if (!e.target.closest('.input')) $('slash').hidden = true; });

  $('btn-cwd').onclick = () => chooseFolder(false);
  // ───────────────────────── approvals
  let appr = null;
  function showApprove(req) {
    const box = $('approve');
    const m = log.querySelector(`.tool[data-id="${CSS.escape(req.id)}"]`);
    if (m) { m.classList.remove('run'); m.classList.add('wait'); }
    phase('Жду разрешения…');
    const [name, arg] = req.label || [req.name, ''];
    let detail = '', q = 'Выполнить?';
    if (req.diff) { detail = diffHtml(req.diff); q = req.isNew ? `Создать ${esc(req.path)}?` : `Изменить ${esc(req.path)}?`; }
    else if (req.cmd) { detail = `<div class="cmd">${esc(req.cmd)}</div>`; q = req.name === 'computer' ? 'Выполнить действие на компьютере?' : 'Выполнить команду?'; }
    const opts = [['yes', 'Да'], ['always', `Да, и не спрашивать для ${esc(name)} ${S.config.mode === 'sandbox' ? 'до конца запуска' : 'в этом чате'}`], ['no', 'Нет, сказать иначе']];
    box.innerHTML = `<div class="t">${esc(name)} <span>${esc(arg)}</span></div>${detail}<div class="q">${q}</div>` +
      opts.map((o, i) => `<button class="opt${i === 0 ? ' sel' : ''}" data-d="${o[0]}"><span class="cur">❯</span>${i + 1}. ${o[1]}${o[0] === 'no' ? ' <span class="k">(esc)</span>' : ''}</button>`).join('');
    box.hidden = false;
    appr = { id: req.id, sel: 0 };
    box.querySelectorAll('.opt').forEach((b, i) => { b.onclick = () => decide(b.dataset.d); b.onmouseenter = () => selOpt(i); });
    follow();
  }
  function selOpt(i) { if (!appr) return; appr.sel = (i + 3) % 3; $('approve').querySelectorAll('.opt').forEach((b, k) => b.classList.toggle('sel', k === appr.sel)); }
  function decide(d) {
    if (!appr) return;
    api('approve', { id: appr.id, decision: d }).catch(() => {});
    const m = log.querySelector(`.tool[data-id="${CSS.escape(appr.id)}"]`);
    if (m && d !== 'no') { m.classList.remove('wait'); m.classList.add('run'); }
    $('approve').hidden = true; appr = null;
    phase(sp.verb + '…');
    $('input').focus();
  }
  function hideApprove(id) { if (appr && appr.id === id) { $('approve').hidden = true; appr = null; } }

  // ───────────────────────── artifacts panel
  function updateArtButton() {
    const n = S.artOrder.length;
    $('btn-artifacts').hidden = !n;
    $('art-count').textContent = n > 1 ? n : '';
  }
  function openPanel() { document.getElementById('app').classList.add('with-panel'); }
  function closePanel() { document.getElementById('app').classList.remove('with-panel'); }
  function openArtifact(id) {
    const a = S.artifacts[id];
    if (!a) return;
    S.artCur = id;
    $('art-tabs').innerHTML = S.artOrder.map(k => { const x = S.artifacts[k]; return `<button class="${k === id ? 'on' : ''}" data-id="${esc(k)}">${esc(x.title)}<span class="v">v${x.version}</span></button>`; }).join('');
    $('art-tabs').querySelectorAll('button').forEach(b => b.onclick = () => openArtifact(b.dataset.id));
    renderArtifact();
    openPanel();
  }
  async function artText(a) { const r = await fetch(a.url + '?v=' + a.version); return r.text(); }
  async function renderArtifact() {
    const a = S.artifacts[S.artCur];
    const body = $('art-body');
    if (!a) { body.innerHTML = ''; return; }
    const preview = (a.type === 'html' || a.type === 'svg') && !S.artCode;
    $('art-view').hidden = !(a.type === 'html' || a.type === 'svg' || a.type === 'markdown');
    if (preview) {
      body.innerHTML = '';
      const f = el('iframe');
      f.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock');
      f.src = a.url + '?v=' + a.version + '&r=' + Date.now();
      body.appendChild(f);
      return;
    }
    const text = await artText(a);
    if (a.type === 'markdown' && !S.artCode) body.innerHTML = `<div class="doc md">${MD.render(text)}</div>`;
    else body.innerHTML = `<div class="code"><pre><code>${MD.highlight(text, a.type === 'code' ? a.lang : a.type === 'markdown' ? 'md' : a.type === 'svg' ? 'svg' : 'html')}</code></pre></div>`;
  }
  $('btn-artifacts').onclick = () => { const app = document.getElementById('app'); if (app.classList.contains('with-panel')) closePanel(); else openArtifact(S.artCur || S.artOrder[S.artOrder.length - 1]); };
  $('art-close').onclick = closePanel;
  $('art-view').onclick = () => { S.artCode = !S.artCode; renderArtifact(); };
  $('art-copy').onclick = async () => { const a = S.artifacts[S.artCur]; if (!a) return; await navigator.clipboard.writeText(await artText(a)); toast('Скопировано'); };
  $('art-save').onclick = async () => { try { const r = await api('artifact/save', { id: S.artCur }); toast('Сохранено: ' + shortPath(r.path)); } catch (e) { toast(e.message); } };
  $('art-open').onclick = () => api('open', { artifact: S.artCur }).catch(e => toast(e.message));

  // ───────────────────────── sessions drawer
  async function openDrawer() {
    document.getElementById('app').classList.add('drawer-open');
    const { sessions, current } = await api('sessions');
    const box = $('sessions');
    box.innerHTML = sessions.length ? '' : '<div class="note" style="padding:10px">Пока пусто</div>';
    sessions.forEach((s, i) => {
      const r = el('div', 'sess' + (s.id === current ? ' cur' : ''));
      r.style.animationDelay = (i * 0.02) + 's';
      r.innerHTML = `<div class="st"><div></div><small>${ago(s.updated)} · ${s.n} сообщ.</small></div><button class="del" title="Удалить">✕</button>`;
      r.querySelector('.st div').textContent = s.title;
      r.onclick = async e => {
        if (e.target.closest('.del')) { e.stopPropagation(); await api('delete', { id: s.id }); r.remove(); return; }
        closeDrawer();
        api('load', { id: s.id }).catch(err => toast(err.message));
      };
      box.appendChild(r);
    });
  }
  function closeDrawer() { document.getElementById('app').classList.remove('drawer-open'); }
  $('btn-sessions').onclick = openDrawer;
  $('new-chat').onclick = () => { closeDrawer(); newChat(); };
  $('scrim').onclick = () => { closeDrawer(); closeSettings(); };
  const newChat = () => api('new', {}).catch(e => toast(e.message));

  // ───────────────────────── settings
  const TOOL_NAMES = {
    files: ['Файлы', 'read · write · edit'],
    shell: ['Терминал', 'PowerShell-команды'],
    artifact: ['Артефакты', 'страницы, документы, схемы'],
    web: ['Интернет', 'поиск и чтение сайтов'],
    computer: ['Компьютер', 'мультикурсор, серии скриншотов, мышь/клавиатура'],
    blender: ['Blender 3D', 'запуск GUI, Python bpy-скрипты и рендер-просмотр'],
    subagent: ['Субагенты', 'изолированные подзадачи (в 1-слотовом LM Studio сбрасывает KV-кэш)']
  };
  const PROFILES = [['fast', 'быстрый'], ['balanced', 'баланс'], ['deep', 'полный']];
  function renderSettings() {
    const c = S.config, o = S.overhead || {};
    const m = $('settings');
    const scroll = m.scrollTop;
    const model = S.models.find(x => x.id === c.model) || {};
    const stableEffort = (c.prefillProfile || 'fast') === 'fast' && /qwen4/i.test([model.arch,model.key,c.model].join(' '));
    const caps = [
      model.quant, model.loaded ? 'загружена' : 'не загружена',
      model.vision ? 'зрение' : model.vision === false ? 'только текст' : '',
      model.tools ? 'нативные вызовы' : model.tools === false ? 'компактные вызовы' : '',
      model.efforts?.length ? 'режимы ' + model.efforts.join(' / ') : '',
      model.ctx ? 'окно ' + fmt(model.ctx) : '', model.batch ? 'batch ' + model.batch : '',
      model.flash ? 'Flash Attention' : ''
    ].filter(Boolean);
    const formats = [['auto', 'авто'], [true, 'Турбо'], [false, 'JSON']];
    m.innerHTML = `<h2>Настройки <button id="set-close">✕</button></h2>
      ${model.id ? `<div class="model-info"><b>${esc(model.id)}</b><div>${esc(caps.join(' · '))}</div></div>` : ''}
      <h3>Инструменты</h3>
      ${Object.keys(TOOL_NAMES).map(k => `<div class="field"><label>${TOOL_NAMES[k][0]}<small>${TOOL_NAMES[k][1]} · ≈${(o.groups || {})[k] || '?'} ток.</small></label><button class="switch${c.tools[k] ? ' on' : ''}" data-tool="${k}"></button></div>`).join('')}
      <h3>Ускорение Prompt Processing</h3>
      <div class="field"><label>Формат вызовов<small>Авто выбирает JSON для моделей с поддержкой инструментов и Турбо для остальных</small></label><div class="seg" id="set-turbo">${formats.map(([v, name], i) => `<button data-index="${i}" class="${c.turboTools === v ? 'on' : ''}">${name}</button>`).join('')}</div></div>
      <div class="field"><label>Профиль prefill<small>объём чтения файлов, вывода команд и качество скриншотов</small></label><div class="seg" id="set-prof">${PROFILES.map(([k, l]) => `<button class="${(c.prefillProfile || 'fast') === k ? 'on' : ''}" data-prof="${k}">${l}</button>`).join('')}</div></div>
      <div class="field"><label>Забывать шаги после задачи<small>сворачивает тяжёлые ходы (&gt;1.2k ток.) в итог, сохраняет короткие диалоги</small></label><button class="switch${c.forgetSteps !== false ? ' on' : ''}" id="set-forget"></button></div>
      <div class="field"><label>Отключать &lt;think&gt; на шагах 2+<small>${stableEffort ? 'Быстрый профиль Qwen4 сохраняет режим на всех шагах для повторного использования кэша.' : 'Смена режима может заставить модель заново обработать историю.'}</small></label><button class="switch${!stableEffort && c.moeFastSteps === true ? ' on' : ''}" id="set-moefast" ${stableEffort ? 'disabled' : ''}></button></div>
      <div class="field"><label>Прогрев KV-кэша<small>Только для загруженной модели. В быстром профиле после ответа прогрев не запускается.</small></label><button class="switch${c.warmup ? ' on' : ''}" id="set-warm"></button></div>
      <h3>Модель</h3>
      <div class="field"><label>Размышления<small>${Array.isArray(model.efforts) ? (model.efforts.length ? 'поддерживаемые уровни модели: ' + model.efforts.join(' · ') : 'эта модель не поддерживает размышления') : 'уровни уточнятся после ответа модели'}</small></label><div class="seg" id="set-think">${allowedThinkLevels().length ? allowedThinkLevels().map(l => `<button class="${thinkVal(c.thinking) === l ? 'on' : ''}" data-lvl="${l}">${THINK_LABEL[l] || l}</button>`).join('') : '<button disabled>нет</button>'}</div></div>
      <div class="field"><label>Макс. токенов ответа<small>0 — по свободному месту в контексте</small></label><input type="number" id="set-max" value="${c.maxTokens}"></div>
      <div class="field"><label>Температура</label><input type="number" step="0.05" id="set-temp" value="${c.temperature}"></div>
      <div class="field"><label>Шагов на задачу</label><input type="number" id="set-steps" value="${c.maxSteps}"></div>
      <div class="field"><label>Ширина скриншота<small>меньше — быстрее prefill и меньше токенов</small></label><input type="number" id="set-shot" value="${c.shotWidth}"></div>
      <div class="field"><label>Адрес сервера<small>LM Studio или OpenAI-совместимый API (например, Colab)</small></label><input type="text" id="set-url" value="${esc(c.baseUrl)}"></div>
      <div class="field"><label>API-ключ<small>Bearer-токен для удалённого сервера (оставь пустым для локального LM Studio)</small></label><input type="password" id="set-apikey" value="${esc(c.apiKey || '')}" placeholder="sk-... (необязательно)" autocomplete="off"></div>
      <div class="overhead">Системный промпт ≈ <b>${o.system}</b> ток. + инструменты ≈ <b>${o.tools}</b> ток. Оценка зависит от выбранного набора.</div>`;
    m.querySelector('#set-close').onclick = closeSettings;
    m.querySelectorAll('[data-tool]').forEach(b => b.onclick = () => { b.classList.toggle('on'); setConfig({ tools: { [b.dataset.tool]: b.classList.contains('on') } }); });
    m.scrollTop = scroll;
    m.querySelectorAll('#set-turbo button').forEach(b => b.onclick = () => setConfig({ turboTools: formats[b.dataset.index][0] }));
    m.querySelectorAll('#set-prof button').forEach(b => b.onclick = () => setConfig({ prefillProfile: b.dataset.prof }));
    m.querySelector('#set-forget').onclick = e => { e.target.classList.toggle('on'); setConfig({ forgetSteps: e.target.classList.contains('on') }); };
    m.querySelector('#set-moefast').onclick = e => { e.target.classList.toggle('on'); setConfig({ moeFastSteps: e.target.classList.contains('on') }); };
    m.querySelector('#set-warm').onclick = e => { e.target.classList.toggle('on'); setConfig({ warmup: e.target.classList.contains('on') }); };
    m.querySelectorAll('#set-think button').forEach(b => b.onclick = () => setThink(b.dataset.lvl));
    const num = (id, key) => m.querySelector(id).onchange = e => setConfig({ [key]: Number(e.target.value) });
    num('#set-max', 'maxTokens'); num('#set-temp', 'temperature'); num('#set-steps', 'maxSteps'); num('#set-shot', 'shotWidth');
    m.querySelector('#set-url').onchange = e => { setConfig({ baseUrl: e.target.value.trim() }); setTimeout(() => api('models').catch(() => {}), 300); };
    m.querySelector('#set-apikey').onchange = e => { setConfig({ apiKey: e.target.value.trim() }); setTimeout(() => api('models').catch(() => {}), 300); };
  }
  function openSettings() { if (S.config.mode === 'sandbox') return openTeam(); renderSettings(); $('settings').hidden = false; document.getElementById('app').classList.add('modal-open'); }
  function closeSettings() { $('settings').hidden = true; document.getElementById('app').classList.remove('modal-open'); }
  $('btn-settings').onclick = () => S.config.mode === 'sandbox' ? openTeam() : openSettings();

  function lightbox(src) { $('lightbox-img').src = src; $('lightbox').hidden = false; }
  $('lightbox').onclick = () => { $('lightbox').hidden = true; };

  // ───────────────────────── slash commands
  const COMMANDS = [
    ['/help', 'список команд'], ['/new', 'новый чат'], ['/clear', 'новый чат'], ['/compact', 'сжать контекст в краткую сводку'],
    ['/resume', 'история чатов'], ['/model', 'выбрать модель'], ['/cwd', 'сменить рабочую папку'], ['/mode', 'режим разрешений: ask | edits | auto | sandbox'], ['/sandbox','настроить команду и доступ'],
    ['/search', 'поиск со ссылками без запуска модели'], ['/think', 'уровень размышлений (только поддерживаемые моделью) | persistent (Sandbox)'], ['/preset', 'пресет инструментов: auto | chat | code | desktop | custom'], ['/tools', 'вкл/выкл группу: files shell artifact web computer blender subagent'], ['/context', 'сколько токенов съедает обвязка'], ['/warmup', 'прогреть KV-кэш префикса в LM Studio'], ['/bench', 'замерить скорость Prompt Processing (TTFT и tok/s)'],
    ['/artifacts', 'показать панель артефактов'], ['/settings', 'настройки'], ['/open', 'открыть рабочую папку в проводнике']
  ];
  let slashSel = 0;
  function updateSlash() {
    const v = $('input').value;
    const box = $('slash');
    if (!v.startsWith('/') || v.includes('\n') || v.includes(' ')) { box.hidden = true; return; }
    const list = COMMANDS.filter(c => c[0].startsWith(v.toLowerCase()));
    if (!list.length) { box.hidden = true; return; }
    slashSel = Math.min(slashSel, list.length - 1);
    box.innerHTML = list.map((c, i) => `<div class="opt${i === slashSel ? ' sel' : ''}" data-c="${c[0]}"><b>${c[0]}</b><span>${c[1]}</span></div>`).join('');
    box.hidden = false;
    box.querySelectorAll('.opt').forEach(o => o.onclick = () => { $('input').value = o.dataset.c + ' '; box.hidden = true; $('input').focus(); autosize(); });
  }
  function runCommand(line) {
    const [cmd, ...rest] = line.trim().split(/\s+/);
    const arg = rest.join(' ');
    switch (cmd) {
      case '/help': add(textNode('**Команды**\n\n' + COMMANDS.map(c => `- \`${c[0]}\` — ${c[1]}`).join('\n') + '\n\n**Клавиши:** Enter — отправить · Shift+Enter — перенос · Esc — прервать · Shift+Tab — режим · ↑ — прошлый запрос · Ctrl+V — вставить картинку')); return true;
      case '/search': if (!arg) { toast('Введи запрос после /search'); return true; } return false;
      case '/new': case '/clear': newChat(); return true;
      case '/compact': api('compact', {}).catch(e => toast(e.message)); return true;
      case '/resume': openDrawer(); return true;
      case '/model':
        if (arg) { const m = S.models.find(x => x.id.includes(arg)); if (m) { setConfig({ model: m.id }); toast('Модель: ' + m.id); } else toast('Не найдено: ' + arg); }
        else $('btn-model').click();
        return true;
      case '/cwd': if (arg) setConfig({ cwd: arg }).then(() => toast('Папка: ' + arg)); else $('btn-cwd').click(); return true;
      case '/sandbox': openTeam(); return true;
      case '/mode': if (arg === 'sandbox') { openTeam(); return true; } if (S.busy && S.config.mode === 'sandbox') return true; if (MODES[arg]) { S.config.mode = arg; updateHints(); setConfig({ mode: arg }); } else cycleMode(); return true;
      case '/think': {
        if (S.config.mode === 'sandbox') {
          if (['low','medium','persistent'].includes(arg)) setConfig({thinking:arg});
          else openTeam();
          return true;
        }
        if (arg === 'persistent') { openTeam(); $('team-effort').value='persistent'; $('team-effort').onchange(); return true; }
        const a = arg.toLowerCase();
        const allowed = allowedThinkLevels();
        if (!allowed.length) { toast('Эта модель не поддерживает размышления'); return true; }
        if (!a) { cycleThink(); const cur = thinkVal(S.config.thinking); toast('Размышления: ' + (THINK_LABEL[cur] || cur)); }
        else {
          const norm = a === 'выкл' ? (allowed.includes('off') ? 'off' : 'none') : a === 'вкл' ? 'on' : a;
          if (allowed.includes(norm)) { setThink(norm); toast('Размышления: ' + (THINK_LABEL[norm] || norm)); }
          else toast('Модель поддерживает только: ' + allowed.join(', '));
        }
        return true;
      }
      case '/tools': {
        if (TOOL_NAMES[arg]) { const on = !S.config.tools[arg]; setConfig({ tools: { [arg]: on } }); toast(`${TOOL_NAMES[arg][0]}: ${on ? 'вкл' : 'выкл'}`); }
        else add(textNode('**Инструменты**\n\n' + Object.keys(TOOL_NAMES).map(k => `- ${S.config.tools[k] ? '✓' : '·'} \`${k}\` — ${TOOL_NAMES[k][1]} (≈${(S.overhead.groups || {})[k]} ток.)`).join('\n') + '\n\n`/tools <имя>` — переключить'));
        return true;
      }
      case '/context': {
        const o = S.overhead, u = S.last;
        add(textNode(`**Контекст**\n\n| | токены |\n|---|---|\n| системный промпт | ≈${o.system} |\n| инструменты | ≈${o.tools} |\n| последний запрос | ${u ? u.prompt : '—'} |\n| окно модели | ${S.ctx || '—'} |\n\nПри нехватке места сокращаются старые ходы и вывод инструментов. Команда /compact создаёт сводку с помощью модели.`));
        return true;
      }
      case '/preset': if (PRESETS.includes(arg)) { S.config.toolPreset = arg; updateHints(); setConfig({ toolPreset: arg }); toast('Пресет: ' + PRESET_LABEL[arg]); } else cyclePreset(); return true;
      case '/warmup': toast('Прогреваю KV-кэш…'); api('warmup', {}).then(r => toast(r.ok ? 'KV-кэш прогрет ✓' : 'Не удалось прогреть')).catch(e => toast(e.message)); return true;
      case '/bench': closeSettings(); toast('Запускаю бенчмарк…'); api('bench', {}).catch(e => toast(e.message)); return true;
      case '/artifacts': if (S.artOrder.length) openArtifact(S.artCur || S.artOrder[S.artOrder.length - 1]); else toast('Артефактов пока нет'); return true;
      case '/settings': openSettings(); return true;
      case '/open': api('open', { cwd: true }); return true;
    }
    return false;
  }

  // ───────────────────────── input
  const input = $('input');
  function autosize() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.4) + 'px'; }
  input.addEventListener('input', () => { autosize(); slashSel = 0; updateSlash(); });

  function submit(text, images, files) {
    text = text.trim();
    images = images || [];
    files = files || [];
    if (!text && !images.length && !files.length) return;
    if (text.startsWith('/') && !images.length && !files.length && runCommand(text)) return;
    if (S.busy) { S.queue.push({ text, images, files }); renderQueue(); return; }
    if (log.querySelector('.welcome')) log.innerHTML = '';
    stick = true;
    add(userNode(text, images, files));
    setBusy(true);
    api('send', { text, images, files }).catch(e => { setBusy(false); add(noteNode(e.message, 'error')); });
  }
  function renderQueue() {
    const q = $('queue');
    q.hidden = !S.queue.length;
    q.innerHTML = S.queue.map(x => `<div class="q">⏳ ${esc((x.text || (x.files && x.files[0] ? x.files[0].name : 'вложение')).slice(0, 80))}</div>`).join('');
  }
  function send() {
    const text = input.value;
    if (!text.trim() && !S.images.length && !S.files.length) return;
    if (text.trim()) { S.history.push(text); S.history = S.history.slice(-50); localStorage.setItem('lm-hist', JSON.stringify(S.history)); }
    S.histIdx = -1;
    const imgs = S.images.slice(), fls = S.files.slice();
    input.value = ''; S.images = []; S.files = []; renderAttach(); autosize(); $('slash').hidden = true;
    submit(text, imgs, fls);
  }

  input.addEventListener('keydown', e => {
    const slash = $('slash');
    if (!slash.hidden) {
      const opts = slash.querySelectorAll('.opt');
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); slashSel = (slashSel + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length; updateSlash(); return; }
      if (e.key === 'Tab' || (e.key === 'Enter' && opts[slashSel] && input.value.trim() !== opts[slashSel].dataset.c)) {
        e.preventDefault(); input.value = opts[slashSel].dataset.c + ' '; slash.hidden = true; autosize(); return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); return; }
    if (e.key === 'ArrowUp' && !input.value && S.history.length) { e.preventDefault(); S.histIdx = S.histIdx < 0 ? S.history.length - 1 : Math.max(0, S.histIdx - 1); input.value = S.history[S.histIdx]; autosize(); return; }
    if (e.key === 'ArrowDown' && S.histIdx >= 0) { e.preventDefault(); S.histIdx++; input.value = S.histIdx < S.history.length ? S.history[S.histIdx] : ''; if (S.histIdx >= S.history.length) S.histIdx = -1; autosize(); }
  });

  document.addEventListener('keydown', e => {
    if (teamDialog.open || picker.open) return;
    if (e.key === 'Escape' && S.busy && S.config.mode === 'sandbox') { e.preventDefault(); forceStop(); return; }
    if (appr) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); selOpt(appr.sel + (e.key === 'ArrowDown' ? 1 : -1)); return; }
      if (['1', '2', '3'].includes(e.key) && document.activeElement !== input) { e.preventDefault(); decide(['yes', 'always', 'no'][+e.key - 1]); return; }
      if (['1', '2', '3'].includes(e.key) && !input.value) { e.preventDefault(); decide(['yes', 'always', 'no'][+e.key - 1]); return; }
      if (e.key === 'Enter' && !input.value.trim()) { e.preventDefault(); decide(['yes', 'always', 'no'][appr.sel]); return; }
      if (e.key === 'Escape') { e.preventDefault(); decide('no'); return; }
    }
    if (e.key === 'Escape') {
      if (!$('lightbox').hidden) { $('lightbox').hidden = true; return; }
      if (!$('settings').hidden) { closeSettings(); return; }
      if (document.getElementById('app').classList.contains('drawer-open')) { closeDrawer(); return; }
      if (!$('slash').hidden) { $('slash').hidden = true; return; }
      if (S.busy) { forceStop(); return; }
      if (S.queue.length) { S.queue = []; renderQueue(); return; }
    }
    if (e.key === 'Tab' && e.shiftKey) { e.preventDefault(); cycleMode(); return; }
    if (e.ctrlKey && e.key.toLowerCase() === 'h') { e.preventDefault(); openDrawer(); return; }
    if (e.ctrlKey && e.key === ',') { e.preventDefault(); openSettings(); return; }
    if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); newChat(); return; }
    if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key.length === 1 && document.activeElement === document.body) input.focus();
  });

  // copy buttons in code blocks
  document.addEventListener('click', e => {
    const b = e.target.closest('[data-copy]');
    if (!b) return;
    const code = b.closest('.code').querySelector('code').innerText;
    navigator.clipboard.writeText(code).then(() => { b.textContent = 'скопировано ✓'; setTimeout(() => { b.textContent = 'копировать'; }, 1400); });
  });

  // attachments: images & text/code files (button, paste, drop)
  function shrinkImage(file) {
    return new Promise(res => {
      const r = new FileReader();
      r.onload = () => {
        const img = new Image();
        img.onload = () => {
          const maxDim = Math.min(1280, Math.max(512, Number(S.config.shotWidth) || 768));
          const k = Math.min(1, maxDim / Math.max(img.width, img.height));
          const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          res(c.toDataURL('image/jpeg', 0.78));
        };
        img.src = r.result;
      };
      r.readAsDataURL(file);
    });
  }
  async function readAttachFile(file) {
    if (file.size > 250 * 1024) { toast(`${file.name}: больше 250 КБ — положи в рабочую папку, агент сам прочитает`); return null; }
    const buf = new Uint8Array(await file.arrayBuffer());
    const sample = buf.subarray(0, Math.min(buf.length, 4096));
    if (sample.includes(0)) { toast(`${file.name}: бинарный файл — поддерживаются текст, код и изображения`); return null; }
    return { name: file.name, size: file.size, text: new TextDecoder('utf-8').decode(buf) };
  }
  async function addFiles(files) {
    for (const f of files) {
      if (f.type.startsWith('image/')) {
        if (S.images.length < 4) S.images.push(await shrinkImage(f));
        else toast('Максимум 4 изображения за раз');
      } else {
        if (S.files.length >= 8) { toast('Максимум 8 файлов за раз'); break; }
        const parsed = await readAttachFile(f);
        if (parsed) S.files.push(parsed);
      }
    }
    renderAttach();
  }
  function renderAttach() {
    const a = $('attach');
    a.hidden = !S.images.length && !S.files.length;
    a.innerHTML = '';
    S.images.forEach((src, i) => {
      const c = el('div', 'chip'); c.innerHTML = `<img src="${src}"><button title="Убрать">✕</button>`;
      c.querySelector('button').onclick = () => { S.images.splice(i, 1); renderAttach(); };
      a.appendChild(c);
    });
    S.files.forEach((f, i) => {
      const c = el('div', 'fchip'); c.innerHTML = `<span>📄</span><span class="fn">${esc(f.name)}</span><span class="fs">${fmtBytes(f.size)}</span><button title="Убрать">✕</button>`;
      c.querySelector('button').onclick = () => { S.files.splice(i, 1); renderAttach(); };
      a.appendChild(c);
    });
  }
  $('btn-attach').onclick = () => $('file-input').click();
  $('file-input').onchange = e => { if (e.target.files.length) addFiles([...e.target.files]); e.target.value = ''; input.focus(); };
  input.addEventListener('paste', e => { const files = [...(e.clipboardData.files || [])]; if (files.length) { e.preventDefault(); addFiles(files); } });
  let dragDepth = 0;
  document.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; $('input-box').classList.add('drag'); });
  document.addEventListener('dragleave', e => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('input-box').classList.remove('drag'); });
  document.addEventListener('dragover', e => e.preventDefault());
  document.addEventListener('drop', e => { e.preventDefault(); dragDepth = 0; $('input-box').classList.remove('drag'); if (e.dataTransfer.files.length) addFiles([...e.dataTransfer.files]); });

  if (!TOKEN) { log.innerHTML = '<div class="msg error"><span class="gut">●</span><div class="body">Нет токена доступа. Запусти LM Agent через LMAgent.vbs или start.cmd.</div></div>'; return; }
  connect();
  input.focus();
})();
