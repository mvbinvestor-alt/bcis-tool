#!/usr/bin/env node
// BCIS server-side news collector. No dependencies. Needs Node 18+ (global fetch).
// Reads sources.json, fetches every source, drops junk, merges duplicates, ranks,
// and writes news.json with a per-source health report. A failing source is reported,
// never hidden. Usage: node scripts/fetch-news.mjs [--sources sources.json] [--out news.json]

import { summarizeItems } from './summarize.mjs';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const UA = 'Mozilla/5.0 (compatible; BCIS-news/1.0; +https://github.com/mvbinvestor-alt/bcis-tool)';
const TIMEOUT_MS = Number(process.env.BCIS_TIMEOUT_MS) || 15000;
const STOP = new Set('the and for with that this from into over about your their are was were has have had will new how why what when who not but can its you our out all one more than just they them these those use using used via per vs'.split(' '));

// ---------- text helpers ----------
export function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
function unCdata(s) { return String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'); }
export function stripHtml(s) {
  return decodeEntities(unCdata(s)).replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}
function tagText(block, name) {
  const m = block.match(new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'i'));
  return m ? m[1] : '';
}
function toIso(s) {
  if (!s) return null;
  const d = new Date(stripHtml(s));
  return isNaN(d) ? null : d.toISOString();
}

// ---------- RSS 2.0 and Atom ----------
export function parseFeed(xml) {
  const out = [];
  const re = /<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi;
  let m;
  while ((m = re.exec(xml))) {
    const b = m[2];
    const title = stripHtml(tagText(b, 'title'));
    let url = '';
    const links = [...b.matchAll(/<link\b([^>]*)>/gi)].map(x => x[1]);
    for (const attrs of links) {
      const href = (attrs.match(/href\s*=\s*["']([^"']+)["']/i) || [])[1];
      const rel = (attrs.match(/rel\s*=\s*["']([^"']+)["']/i) || [])[1];
      if (href && (!rel || rel === 'alternate')) { url = decodeEntities(href); break; }
    }
    if (!url) url = stripHtml(tagText(b, 'link'));
    if (!url) { const g = stripHtml(tagText(b, 'guid')); if (/^https?:\/\//.test(g)) url = g; }
    const published = toIso(tagText(b, 'pubDate') || tagText(b, 'published') || tagText(b, 'updated') || tagText(b, 'dc:date'));
    const body = tagText(b, 'summary') || tagText(b, 'description') || tagText(b, 'content:encoded') || tagText(b, 'content');
    let excerpt = stripHtml(body);
    if (excerpt.length > 320) excerpt = excerpt.slice(0, 317).replace(/\s+\S*$/, '') + '...';
    if (excerpt.length < 40) excerpt = '';
    if (title && /^https?:\/\//.test(url)) out.push({ title, url, published, excerpt });
  }
  return out;
}

// ---------- URLs and titles ----------
const TRACKING = /^(utm_|mc_|fbclid|gclid|ref$|ref_|source$|cmpid|igshid)/i;
export function canonicalUrl(u) {
  try {
    const x = new URL(u);
    x.hash = '';
    for (const k of [...x.searchParams.keys()]) if (TRACKING.test(k)) x.searchParams.delete(k);
    let p = x.pathname.replace(/\/+$/, '');
    const q = x.searchParams.toString();
    return 'https://' + x.hostname.toLowerCase().replace(/^www\./, '') + p + (q ? '?' + q : '');
  } catch { return u; }
}
export function hostOf(u) { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } }
export function tokens(t) {
  return new Set(String(t).toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter(w => w.length >= 3 && !STOP.has(w)));
}
export function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let i = 0; for (const x of a) if (b.has(x)) i++;
  return i / (a.size + b.size - i);
}
function isBlocked(url, blockDomains) {
  const h = hostOf(url);
  return blockDomains.some(d => h === d || h.endsWith('.' + d));
}

// ---------- fetching ----------
async function fetchText(url, ms = TIMEOUT_MS, headers = {}) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': '*/*', ...headers }, signal: AbortSignal.timeout(ms), redirect: 'follow' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.text();
}

async function readSource(src) {
  if (src.type === 'rss') {
    const xml = await fetchText(src.url);
    const items = parseFeed(xml);
    if (!items.length) throw new Error('feed parsed but has no items (wrong address or changed format?)');
    return items.map(i => ({ ...i, site: src.name }));
  }
  if (src.type === 'hn') {
    const data = JSON.parse(await fetchText(src.url));
    if (!Array.isArray(data.hits)) throw new Error('unexpected Hacker News response');
    return data.hits.filter(h => h.url && h.title && (h.points || 0) >= (src.minPoints || 0)).map(h => ({
      title: h.title, url: h.url, published: toIso(h.created_at), excerpt: '', site: 'Hacker News',
      signals: { hn_points: h.points || 0, hn_comments: h.num_comments || 0, hn_url: 'https://news.ycombinator.com/item?id=' + h.objectID },
    }));
  }
  if (src.type === 'newsapi') {
    const key = process.env.NEWSAPI_KEY;
    if (!key) { const e = new Error('skipped: no NEWSAPI_KEY secret set'); e.skip = true; throw e; }
    const all = [];
    for (const q of src.queries || []) {
      const u = 'https://newsapi.org/v2/everything?language=en&sortBy=publishedAt&pageSize=10&q=' + encodeURIComponent(q);
      const data = JSON.parse(await fetchText(u, TIMEOUT_MS, { 'X-Api-Key': key }));
      if (data.status && data.status !== 'ok') throw new Error('NewsAPI: ' + (data.message || data.code || data.status));
      for (const a of data.articles || []) {
        if (a.title && a.url && a.title !== '[Removed]') all.push({ title: a.title, url: a.url, published: toIso(a.publishedAt), excerpt: stripHtml(a.description || '').slice(0, 320), site: (a.source && a.source.name) || 'NewsAPI' });
      }
    }
    return all;
  }
  throw new Error('unknown source type: ' + src.type);
}

async function ogDescription(url) {
  const html = (await fetchText(url, 8000, { 'Accept': 'text/html' })).slice(0, 250000);
  const metas = [...html.matchAll(/<meta\b[^>]*>/gi)].map(x => x[0]);
  for (const key of ['og:description', 'twitter:description', 'description']) {
    for (const t of metas) {
      const k = (t.match(/(?:property|name)\s*=\s*["']([^"']+)["']/i) || [])[1];
      if (k && k.toLowerCase() === key) {
        const c = (t.match(/content\s*=\s*["']([^"']*)["']/i) || [])[1];
        const s = stripHtml(c || '');
        if (s.length >= 40) return s.length > 320 ? s.slice(0, 317).replace(/\s+\S*$/, '') + '...' : s;
      }
    }
  }
  return '';
}

// ---------- ranking ----------
function compilePillars(p) {
  const o = {}; for (const k of Object.keys(p)) o[k] = new RegExp(p[k], 'gi'); return o;
}
export function classify(text, pillarRes) {
  const counts = {}; let best = null, bestN = 0, relevance = 0;
  for (const [k, re] of Object.entries(pillarRes)) {
    re.lastIndex = 0;
    const n = (text.match(re) || []).length;
    counts[k] = n;
    relevance += (k === 'leadership' ? 0.5 : 1) * Math.min(n, 3) * 0.75;
    if (n > bestN) { bestN = n; best = k; }
  }
  return { pillar: best || 'global', relevance: Math.min(3, relevance), counts };
}

export function rank(rawItems, cfg, now = Date.now()) {
  const pillarRes = compilePillars(cfg.pillars);
  const tierW = cfg.tierWeight;
  const order = [...rawItems].sort((a, b) => (b.tierWeight - a.tierWeight) || ((a.ts || 0) - (b.ts || 0)));
  const clusters = [];
  for (const it of order) {
    const tk = tokens(it.title);
    let hit = null;
    for (const c of clusters) {
      if (c.canon === it.canon || (tk.size >= 4 && c.tk.size >= 4 && jaccard(tk, c.tk) >= 0.6)) { hit = c; break; }
    }
    if (!hit) { clusters.push({ rep: it, canon: it.canon, tk, members: [it] }); continue; }
    hit.members.push(it);
    if (!hit.rep.excerpt && it.excerpt) hit.rep.excerpt = it.excerpt;
  }
  const out = [];
  for (const c of clusters) {
    const r = c.rep;
    const hnM = c.members.find(m => m.signals);
    const signals = hnM ? hnM.signals : null;
    const outlets = new Set(c.members.filter(m => m.sourceType !== 'hn').map(m => hostOf(m.url)));
    const corroborators = Math.max(0, outlets.size - 1);
    const also = c.members.filter(m => m !== r && m.sourceType !== 'hn' && hostOf(m.url) !== hostOf(r.url))
      .map(m => ({ site: m.site, url: m.url })).slice(0, 4);
    const cl = classify(r.title + ' ' + r.excerpt, pillarRes);
    if (r.forcePillar) { cl.pillar = r.forcePillar; cl.relevance = 3; }
    if (!r.all && cl.relevance < 0.75) continue;
    const ageH = r.ts ? Math.max(0, (now - r.ts) / 3.6e6) : 48;
    const recency = 3 * Math.exp(-ageH / 36);
    const corro = Math.min(3, 1.5 * corroborators);
    const sig = signals ? Math.min(2, Math.log10(1 + signals.hn_points) / 1.5) : 0;
    const score = Math.round((tierW[r.tier] + recency + corro + sig + cl.relevance) * 100) / 100;
    out.push({
      id: crypto.createHash('sha1').update(c.canon).digest('hex').slice(0, 10),
      title: r.title, url: r.url, site: r.site, source_id: r.sourceId, tier: r.tier,
      published: r.ts ? new Date(r.ts).toISOString() : null,
      excerpt: r.excerpt || '', pillar: cl.pillar, score, signals, also,
    });
  }
  out.sort((a, b) => b.score - a.score);
  const per = {}, kept = [];
  for (const it of out) {
    const cap = (cfg._caps || {})[it.source_id] || cfg.settings.perSourceCap;
    per[it.source_id] = (per[it.source_id] || 0) + 1;
    if (per[it.source_id] <= cap) kept.push(it);
    if (kept.length >= cfg.settings.maxItems) break;
  }
  // Keep a minimum number of items per tier (papers) so they are not crowded out.
  for (const [tier, want] of Object.entries((cfg.settings && cfg.settings.reserve) || {})) {
    const have = kept.filter(i => i.tier === tier).length;
    if (have >= want) continue;
    const extra = out.filter(i => i.tier === tier && !kept.includes(i)).slice(0, want - have);
    for (const e of extra) {
      let idx = -1;
      for (let k = kept.length - 1; k >= 0; k--) if (kept[k].tier !== tier) { idx = k; break; }
      if (idx < 0) break;
      kept.splice(idx, 1, e);
    }
  }
  kept.sort((a, b) => b.score - a.score);
  return kept;
}

// ---------- main ----------
// Catches a classic JSON mistake: "\b" written with one backslash becomes a control character and silently matches nothing.
export function checkConfig(cfg) {
  const bad = [];
  const chk = (label, v) => { if (typeof v === 'string' && /[\x00-\x1f]/.test(v)) bad.push(label); };
  chk('titleExclude', cfg.titleExclude);
  for (const [k, v] of Object.entries(cfg.pillars || {})) chk('pillars.' + k, v);
  for (const src of cfg.sources || []) { chk(src.id + '.titleExclude', src.titleExclude); chk(src.id + '.require', src.require); }
  if (bad.length) throw new Error('sources.json has a control character in a pattern (use \\\\b, not \\b): ' + bad.join(', '));
}

export async function collect(cfg, now = Date.now()) {
  const settings = cfg.settings || {};
  const titleEx = cfg.titleExclude ? new RegExp(cfg.titleExclude, 'i') : null;
  cfg._caps = {};
  const health = [];
  const raw = [];
  await Promise.all(cfg.sources.map(async src => {
    const t0 = Date.now();
    const h = { id: src.id, name: src.name, type: src.type, status: 'ok', fetched: 0, usable: 0, error: null, ms: 0 };
    try {
      const items = await readSource(src);
      h.fetched = items.length;
      const srcEx = src.titleExclude ? new RegExp(src.titleExclude, 'i') : null;
      const reqRe = src.require ? new RegExp(src.require, 'i') : null;
      const maxAge = (src.maxAgeHours || settings.maxAgeHours || 168) * 3.6e6;
      if (src.maxKeep) cfg._caps[src.id] = src.maxKeep;
      for (const i of items) {
        if (src.tier === 'release') { const nm = src.name.replace(/\s*releases$/i, ''); if (!i.title.toLowerCase().includes(nm.toLowerCase())) i.title = nm + ' ' + i.title; }
        if (isBlocked(i.url, cfg.blockDomains || [])) continue;
        if (titleEx && titleEx.test(i.title)) continue;
        if (srcEx && srcEx.test(i.title)) continue;
        if (reqRe && !reqRe.test(i.title + ' ' + (i.excerpt || ''))) continue;
        const ts = i.published ? Date.parse(i.published) : null;
        if (ts && now - ts > maxAge) continue;
        if (ts && ts - now > 36 * 3.6e6) continue;
        raw.push({ ...i, ts, canon: canonicalUrl(i.url), sourceId: src.id, sourceType: src.type, tier: src.tier,
          tierWeight: cfg.tierWeight[src.tier] || 1, forcePillar: src.forcePillar || null, all: !!src.all });
        h.usable++;
      }
    } catch (e) {
      if (e.skip) { h.status = 'skipped'; h.error = e.message.replace(/^skipped: /, ''); }
      else { h.status = 'error'; h.error = (e.name === 'TimeoutError' ? 'timed out' : e.message || String(e)).slice(0, 160); }
    }
    h.ms = Date.now() - t0;
    health.push(h);
  }));
  health.sort((a, b) => cfg.sources.findIndex(s => s.id === a.id) - cfg.sources.findIndex(s => s.id === b.id));

  let items = rank(raw, cfg, now);

  // Give link-only items (Hacker News) a real excerpt from the page itself.
  const todo = items.filter(i => !i.excerpt).slice(0, settings.enrichTop || 0);
  let enrichOk = 0;
  await Promise.all(todo.map(async i => { try { const d = await ogDescription(i.url); if (d) { i.excerpt = d; enrichOk++; } } catch { /* reported in count */ } }));
  return { items, health, enrich: { tried: todo.length, ok: enrichOk } };
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const srcFile = path.resolve(arg('--sources', path.join(root, 'sources.json')));
  const outFile = path.resolve(arg('--out', path.join(root, 'news.json')));
  const cfg = JSON.parse(await fs.readFile(srcFile, 'utf8'));
  checkConfig(cfg);
  const now = Date.now();
  const res = await collect(cfg, now);

  let payload = { version: 1, generated_at: new Date(now).toISOString(), stale: false, enrich: res.enrich, health: res.health, items: res.items };
  if (!res.items.length) {
    try {
      const prev = JSON.parse(await fs.readFile(outFile, 'utf8'));
      if (prev.items && prev.items.length) { payload = { ...payload, stale: true, items: prev.items, previous_generated_at: prev.stale ? prev.previous_generated_at : prev.generated_at }; }
    } catch { /* no previous file */ }
  }
  if (!payload.stale) {
    let prevItems = [];
    try { prevItems = JSON.parse(await fs.readFile(outFile, 'utf8')).items || []; } catch { /* first run */ }
    payload.summaries = await summarizeItems(payload.items, { key: process.env.GROQ_API_KEY, prevItems, max: (cfg.settings && cfg.settings.summarize) || 20, fetchImpl: globalThis.fetch });
    console.log('summaries:', JSON.stringify(payload.summaries));
  }
  await fs.writeFile(outFile, JSON.stringify(payload, null, 1) + '\n');
  for (const h of res.health) console.log(`${h.status.toUpperCase().padEnd(7)} ${h.id.padEnd(14)} fetched=${String(h.fetched).padStart(3)} usable=${String(h.usable).padStart(3)} ${h.ms}ms ${h.error || ''}`);
  console.log(`kept ${payload.items.length} items${payload.stale ? ' (STALE: all sources failed, kept previous items)' : ''}; ${res.health.filter(h => h.status === 'ok').length}/${res.health.length} sources ok`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error('fatal:', e); process.exit(1); });
}
