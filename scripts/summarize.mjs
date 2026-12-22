// Machine-written summaries for the top stories. Uses only each story's own title + excerpt.
// Any summary that adds a number or a name not in that text is dropped. Failure never breaks the feed.
import crypto from 'node:crypto';

const MODEL = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
const BASE = (process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, '');

export function sourceHash(it) {
  return crypto.createHash('sha1').update((it.title || '') + '|' + (it.excerpt || '')).digest('hex').slice(0, 12);
}

// Digits, all-caps tokens, and capitalized mid-sentence words in the summary must all appear in the source text.
export function unsupportedTerms(summaryText, sourceText) {
  const src = ' ' + sourceText.toLowerCase().replace(/[^a-z0-9.\-+%$ ]/g, ' ') + ' ';
  const bad = [];
  const words = summaryText.replace(/[\u2019]/g, "'").split(/\s+/).filter(Boolean);
  words.forEach((raw, i) => {
    const w = raw.replace(/^[("'\u201c]+|[)"'.,;:!?\u201d]+$/g, '');
    if (!w) return;
    const l = w.toLowerCase().replace(/'s$/, '');
    const prev = words[i - 1] || '';
    const sentenceStart = i === 0 || /[.!?]$/.test(prev);
    let hard = false;
    if (/\d/.test(w)) hard = true;
    else if (/^[A-Z]{2,}$/.test(w)) hard = true;
    else if (/[a-z][A-Z]/.test(w) || /-[A-Z]/.test(w)) hard = true;
    else if (/^[A-Z][a-z]{2,}$/.test(w) && !sentenceStart) hard = true;
    if (hard && !src.includes(' ' + l + ' ') && !src.includes(l)) bad.push(w);
  });
  return [...new Set(bad)];
}

export function checkSummary(obj, it) {
  if (!obj || typeof obj.what !== 'string' || typeof obj.why !== 'string') return 'bad shape';
  const what = obj.what.trim(), why = obj.why.trim();
  if (what.length < 20 || what.length > 260) return 'what: bad length';
  if (why.length < 15 || why.length > 220) return 'why: bad length';
  if (/\d/.test(why)) return 'why: contains a number';
  const text = (it.title || '') + ' ' + (it.excerpt || '');
  const bad = unsupportedTerms(what + ' ' + why, text);
  if (bad.length) return 'not in source: ' + bad.slice(0, 4).join(', ');
  return null;
}

const SYSTEM = `You write two short lines for a news card used by a data and AI platform leader.
Use ONLY the title and excerpt you are given. Do not add any fact, number, name, date, product or claim that is not in them. If the excerpt is thin, stay thin.
Return JSON: {"what": "...", "why": "..."}.
"what": one plain sentence, under 220 characters, saying what the item reports.
"why": one plain sentence, under 200 characters, no numbers, saying what a person running data or AI delivery might want to check or watch because of it. Phrase it as a question or a thing to check, not as a verdict.
No hype words, no "game-changer", no "landscape", no "leverage".`;

async function callGroq(key, it, fetchImpl, timeoutMs) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetchImpl(BASE + '/chat/completions', {
      method: 'POST', signal: ctl.signal,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: MODEL, temperature: 0.2, max_tokens: 220, response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: `TITLE: ${it.title}\nEXCERPT: ${it.excerpt}` }] }),
    });
    if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
    const j = await r.json();
    return JSON.parse(j.choices[0].message.content);
  } finally { clearTimeout(t); }
}

export async function summarizeItems(items, { key, prevItems = [], max = 20, fetchImpl = fetch, timeoutMs = 20000, delayMs = 250 } = {}) {
  const stat = { status: 'skipped', tried: 0, ok: 0, cached: 0, rejected: 0, failed: 0, error: null, model: MODEL };
  if (!key) { stat.error = 'no GROQ_API_KEY secret set'; return stat; }
  const prev = new Map(prevItems.filter(p => p.summary && p.summary.h).map(p => [p.url, p.summary]));
  stat.status = 'ok';
  const cands = items.filter(i => i.excerpt && i.excerpt.length >= 80).slice(0, max);
  for (const it of cands) {
    const h = sourceHash(it);
    const old = prev.get(it.url);
    if (old && old.h === h) { it.summary = old; stat.cached++; continue; }  // includes earlier rejections: no point asking again for the same text
    stat.tried++;
    try {
      const obj = await callGroq(key, it, fetchImpl, timeoutMs);
      const why = checkSummary(obj, it);
      if (why) { stat.rejected++; stat.lastRejected = it.id + ': ' + why; it.summary = { h, rejected: why }; continue; }
      it.summary = { what: obj.what.trim(), why: obj.why.trim(), h, model: MODEL };
      stat.ok++;
    } catch (e) {
      stat.failed++;
      if (e.status === 401 || e.status === 403) { stat.status = 'error'; stat.error = 'Groq rejected the key (HTTP ' + e.status + '). Check the GROQ_API_KEY secret is a Groq key (console.groq.com), not a Grok/xAI key.'; break; }
      if (e.status === 429) { stat.status = 'partial'; stat.error = 'Groq rate limit (429); remaining stories keep no summary this run'; break; }
      stat.error = String(e.message || e).slice(0, 120);
    }
    if (delayMs) await new Promise(r => setTimeout(r, delayMs));
  }
  if (stat.status === 'ok' && stat.failed && !stat.ok && !stat.cached) stat.status = 'error';
  return stat;
}
