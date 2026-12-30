'use strict';
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const dns = require('node:dns');

const UA = 'LM-Agent/1.2 (local desktop search client; Node.js)';
const cache = new Map();
function cached(key) {
  const item = cache.get(key);
  if (item?.expires > Date.now()) return item.value;
  cache.delete(key);
}
function keep(key, value, seconds) {
  if (cache.size >= 24) cache.delete(cache.keys().next().value);
  cache.set(key, { value, expires: Date.now() + seconds * 1000 });
  return value;
}
const deadline = (signal, ms) => AbortSignal.any([signal, AbortSignal.timeout(ms)].filter(Boolean));

function decode(s) {
  return String(s).replace(/&(#x?[\da-f]+|amp|lt|gt|quot|apos|nbsp|ndash|mdash|hellip|laquo|raquo);/gi, (m, e) => {
    e = e.toLowerCase();
    if (e[0] === '#') {
      const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return Number.isInteger(n) && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', laquo: '«', raquo: '»' }[e];
  });
}
const plain = s => decode(String(s || '').replace(/<[^<>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

function htmlToText(html, url) {
  const title = plain(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]);
  let s = html.replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|head|template|nav|footer|aside|form)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] || s;
  if (url) s = s.replace(/<a\b[^>]*?\shref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, t) => {
    const label = plain(t);
    if (!label || href.startsWith('#')) return label;
    try {
      const link = new URL(decode(href), url);
      if (/^https?:$/.test(link.protocol) && link.href.length < 220) return '[' + label + '](' + link.href + ')';
    } catch { /* malformed link */ }
    return label;
  });
  s = s.replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/pre)\b[^>]*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ').replace(/<h([1-6])\b[^>]*>/gi, (_, n) => '\n' + '#'.repeat(+n) + ' ')
    .replace(/<[^<>]*>/g, ' ');
  s = decode(s).replace(/[ \r\t\f\v\u00a0]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return title && !s.startsWith(title) ? title + '\n' + s : s;
}

async function limited(stream, limit, type = '') {
  let total = 0;
  const parts = [];
  for await (const part of stream) {
    total += part.length;
    if (total > limit) throw new Error('Слишком большая страница');
    parts.push(part);
  }
  const bytes = Buffer.concat(parts);
  const enc = /charset\s*=\s*['"]?([\w.-]+)/i.exec(type + ' ' + bytes.subarray(0, 1024).toString('latin1'))?.[1];
  try { return new TextDecoder(enc || 'utf-8').decode(bytes); } catch { return bytes.toString(); }
}

// Check every redirect and DNS answer at connection time. Never forward credentials.
const local = new net.BlockList();
for (const subnet of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16','172.16.0.0/12','192.0.0.0/24','192.168.0.0/16','198.18.0.0/15','224.0.0.0/3']) {
  const [addr, bits] = subnet.split('/');
  local.addSubnet(addr, Number(bits));
}
function isPublic(ip) {
  if (net.isIPv4(ip)) return !local.check(ip);
  return !!net.isIPv6(ip) && /^[23][\da-f]{3}:/i.test(ip) && !/^2002:|^2001:0*:/i.test(ip);
}
function lookup(host, opts, cb) {
  dns.lookup(host, { all: true }, (err, addresses) => {
    if (err) return cb(err);
    const ok = addresses.filter(x => isPublic(x.address));
    if (!ok.length) return cb(new Error('Локальные адреса недоступны для веб-инструмента'));
    if (opts.all) return cb(null, ok);
    cb(null, ok[0].address, ok[0].family);
  });
}
function publicUrl(input) {
  const url = new URL(input);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || (net.isIP(host) && !isPublic(host)) ||
      /(^|\.)(localhost|local)\.?$/i.test(host)) throw new Error('Нужен публичный HTTP(S) URL');
  url.hash = '';
  return url;
}
async function page(url, signal) {
  for (let hop = 0; hop <= 5; hop++) {
    const client = url.protocol === 'https:' ? https : http;
    const r = await new Promise((resolve, reject) => {
      client.get(url, { signal, lookup, agent: false, headers: {
        'user-agent': UA, accept: 'text/html,text/plain,application/json,application/xml', 'accept-encoding': 'identity'
      } }, resolve).on('error', reject);
    });
    const status = r.statusCode;
    if ([301,302,303,307,308].includes(status) && r.headers.location) {
      r.destroy();
      url = publicUrl(new URL(r.headers.location, url));
      continue;
    }
    const type = r.headers['content-type'] || '';
    if (status >= 400 || !/text|json|xml|javascript/i.test(type)) {
      r.destroy();
      throw new Error('HTTP ' + status + ' ' + type + ' ' + url.hostname);
    }
    let body = await limited(r, 3 * 1024 * 1024, type);
    if (/html/i.test(type)) body = htmlToText(body, url);
    if (!body.trim()) throw new Error('Нет читаемого текста');
    return { url: url.href, status, body };
  }
  throw new Error('Слишком много перенаправлений');
}
async function fetchUrl(args, signal, size = 5500) {
  signal?.throwIfAborted();
  const raw = String(args.url || '').trim();
  if (!raw) throw new Error('url required');
  const url = publicUrl(/^[a-z][\w+.-]*:/i.test(raw) ? raw : 'https://' + raw);
  const key = 'page:' + url.href;
  let p = cached(key);
  if (!p) {
    p = await page(url, deadline(signal, 12000));
    if (p.body.length <= 500000) keep(key, p, 90);
  }
  let start = Math.max(0, Math.floor(Number(args.start) || 0));
  if (args.find) {
    const pos = p.body.toLowerCase().indexOf(String(args.find).toLowerCase(), start);
    if (pos < 0) throw new Error('Текст не найден на странице');
    start = Math.max(start, pos - Math.floor(size / 6));
  }
  const end = start + size;
  return `HTTP ${p.status} ${p.url}\n${p.body.slice(start, end)}` +
    (end < p.body.length ? `\n[more: start=${end} of ${p.body.length}]` : '');
}

function parseRSS(xml) {
  if (!/<rss\b/i.test(xml)) throw new Error('RSS недоступен');
  return Array.from(xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)).slice(0, 24).map(m => {
    const field = tag => {
      const value = m[1].match(new RegExp('<' + tag + '\\b[^>]*>([\\s\\S]*?)</' + tag + '>', 'i'))?.[1] || '';
      return decode(value.replace(/<!\[CDATA\[|\]\]>/g, '')).trim();
    };
    return { title: field('title'), url: field('link'), snippet: field('description'), date: field('pubDate') };
  });
}
const joinParts = s => Array.isArray(s) ? s.map(p => p.value).join('') : s || '';
const parseMwmbl = raw => JSON.parse(raw).slice(0, 20).map(r => ({
  url: r.url, title: joinParts(r.title), snippet: joinParts(r.extract)
}));
function parseWiki(raw, lang) {
  return JSON.parse(raw).pages.map(x => ({
    url: 'https://' + lang + '.wikipedia.org/wiki/' + encodeURIComponent(x.key), title: x.title, snippet: x.excerpt || x.description
  }));
}

const words = s => (s.toLowerCase().match(/[\p{L}\d]+/gu) || []).filter(w => w.length > 1);
function rank(rows, query) {
  const site = query.match(/\bsite:([\w.-]+)/i)?.[1]?.toLowerCase();
  const terms = [...new Set(words(query.replace(/\bsite:\S+/ig, '')))];
  const targets = terms.filter(w => !/^(?:официальный|сайт|новости|последние|сегодня|документаци[яию]|как|где|что|это|the|of|for|and|how|to|is|what|official|site|news|latest|docs|documentation)$/.test(w));
  const seen = new Map();
  for (const [index, raw] of rows.entries()) {
    let url;
    try { url = publicUrl(raw.url); } catch { continue; }
    const host = url.hostname.replace(/^www\./, '');
    if (site && host !== site && !host.endsWith('.' + site)) continue;
    for (const k of [...url.searchParams.keys()]) if (/^(utm_|gclid$|fbclid$)/i.test(k)) url.searchParams.delete(k);
    const key = host + url.pathname.replace(/\/$/, '') + url.search;
    const title = plain(raw.title).slice(0, 145);
    if (!title || url.href.length > 2048) continue;
    const snippet = plain(raw.snippet).slice(0, 230);
    const head = new Set(words(title + ' ' + host + ' ' + url.pathname));
    const extra = new Set(words(snippet));
    let score = terms.reduce((n, w) => n + (head.has(w) ? 4 : extra.has(w) ? 1 : 0), 0);
    const lead = targets.slice(0, 2).filter(t => head.has(t)).length;
    const phrase = targets.slice(0, 2).join('');
    const brand = phrase.length > 3 && host.replace(/[.-]/g, '').includes(phrase);
    if (targets.length >= 2 && (lead === 2 || brand)) score += brand ? 12 : 7;
    if (!score && terms.length && !site && raw.provider !== 'Новости') continue;
    score += 1 / (1 + index) + (snippet ? .4 : 0) + (raw.provider === 'Новости' ? 14 : 0);
    const prev = seen.get(key);
    if (!prev || prev.score < score) seen.set(key, {
      url: url.href, title, snippet, score, lead, host, date: plain(raw.date).slice(0, 40), provider: raw.provider
    });
  }
  const sorted = [...seen.values()].sort((a,b) => b.score - a.score);
  const close = sorted.filter(r => r.lead === 2);
  if (close.length >= 2 && !sorted.some(r => r.provider === 'Новости')) return close;
  return sorted;
}

async function provider(name, url, parse, signal) {
  const response = await fetch(url, { signal, headers: { 'user-agent': UA } });
  if (!response.ok) { await response.body?.cancel(); throw new Error(name + ' HTTP ' + response.status); }
  return parse(await limited(response.body, 1024 * 1024)).map(r => ({ ...r, provider: name }));
}

async function search(args, signal) {
  signal?.throwIfAborted();
  const q = String(args.q || args.query || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!q) throw new Error('q required');
  const lang = /[а-яё]/i.test(q) ? 'ru' : 'en';
  const news = /новост|новости|сегодня|последние события|\b(news|today|breaking)\b/i.test(q);
  const key = 'search:' + q.toLowerCase();
  const hit = cached(key);
  if (hit) return { ...hit, cached: true };
  const enc = encodeURIComponent(q);
  const limit = deadline(signal, 6500);
  const jobs = [];
  const add = (name, url, parse) => jobs.push(provider(name, url, parse, deadline(limit, 4200)));
  if (process.env.LMAGENT_SEARXNG) {
    const url = new URL('search', process.env.LMAGENT_SEARXNG.replace(/\/?$/, '/'));
    url.search = new URLSearchParams({ q, format: 'json', language: lang });
    add('SearXNG', url, t => JSON.parse(t).results.slice(0, 20).map(r => ({ ...r, snippet: r.content })));
  } else {
    const technical = q.replace(/\bsite:\S+/ig, '').replace(/[а-яё]+/gi, ' ').replace(/\s+/g, ' ').trim();
    const mixed = lang === 'ru' && /[a-z]/i.test(technical) && words(technical).length > 1;
    add('Mwmbl', 'https://api.mwmbl.org/search?s=' + (mixed ? encodeURIComponent(technical) : enc), parseMwmbl);
    add('Bing', 'https://www.bing.com/search?format=rss&setlang=' + lang + '&q=' + enc, parseRSS);
    if (news) {
      const locale = lang === 'ru' ? 'hl=ru&gl=RU&ceid=RU:ru' : 'hl=en-US&gl=US&ceid=US:en';
      add('Новости', 'https://news.google.com/rss/search?' + locale + '&q=' + enc, parseRSS);
    }
  }
  const results = await Promise.allSettled(jobs);
  signal?.throwIfAborted();
  const rows = results.flatMap(r => r.value || []);
  let ranked = rank(rows, q);
  if (!process.env.LMAGENT_SEARXNG && ranked.length < 3 && !/\bsite:/i.test(q)) {
    try {
      const wiki = await provider('Wikipedia', `https://${lang}.wikipedia.org/w/rest.php/v1/search/page?limit=5&q=${enc}`,
        t => parseWiki(t, lang), limit);
      ranked = rank([...rows, ...wiki], q);
    } catch { /* optional fallback */ }
    signal?.throwIfAborted();
  }
  const errors = results.filter(r => r.status === 'rejected').map(r => r.reason.message);
  if (!ranked.length) throw new Error(errors.length === jobs.length ? 'Поиск недоступен. ' + errors.join(', ') : 'Нет релевантных результатов. Уточни запрос.');
  const hosts = new Map();
  const sources = ranked.filter(r => {
    const count = hosts.get(r.host) || 0;
    hosts.set(r.host, count + 1);
    return count < 2 || /\bsite:/i.test(q) || r.provider === 'Новости';
  }).slice(0, 6);
  const text = sources.map((r, i) => `[${i+1}] ${r.title}${r.date ? ' · ' + r.date : ''}\n${r.url.length <= 250 ? r.url : r.host + ' (fetch by number)'}${r.snippet ? '\n' + r.snippet : ''}`).join('\n\n');
  return keep(key, { sources, text }, news ? 90 : 300);
}

module.exports = { search, fetchUrl, htmlToText, parseRSS, parseMwmbl, rank, publicUrl, isPublic };
