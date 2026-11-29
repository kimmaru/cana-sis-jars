// 여섯 항아리 — every finished play, kept apart from the leaderboard, for the tally after an event.
//
// Each play is its own small file in the same private Blob store, and the file's name holds everything the tally
// needs, so one list() reads up to a thousand plays without opening a single file:
//   cana-six-jars/plays/<date KST>/<hhmmss KST>.<id>.<score>.<seconds played>.<name, base64url>.json
// Nothing is read and rewritten, so devices never wait on each other or overwrite each other. One write per play
// (one "advanced operation"); a play sent twice lands on the same file.
//
// POST /api/plays  { plays: [{ id, name, score, dur, at }] }  → { ok: [ids], rejected: [ids], failed: [{ id, error }] }
// GET  /api/plays  [?day=YYYY-MM-DD] [&from=HH:MM] [&to=HH:MM] [&format=csv]
//      → the plays, oldest first, as JSON with a short summary, or as a CSV file that opens in Excel
//
// Optional: with the environment variable BOARD_KEY set, POST needs the same value in the x-board-key header.
import { put, list } from '@vercel/blob';

const ROOT = 'cana-six-jars/plays/';
const ID = /^[A-Za-z0-9_-]{3,40}$/, DAY = /^\d{4}-\d{2}-\d{2}$/, HM = /^\d{2}:\d{2}$/;
const MAX_BATCH = 50, MAX_BODY = 32 * 1024, MAX_SCORE = 900, MAX_DUR = 3600;
const KST = 9 * 3600e3;

const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra }
});
const errText = e => `${(e && e.name) || 'Error'}: ${String((e && e.message) || e).slice(0, 240)}`;
const text = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
function stamp(at) {
  // when the play ended, as the device says, within reason
  const t = Date.parse(at), n = Date.now();
  return Number.isFinite(t) && t <= n + 5 * 60e3 && t >= n - 60 * 864e5 ? t : n;
}
const kst = t => new Date(t + KST).toISOString();   // 'YYYY-MM-DDTHH:MM:SS.sssZ', read as Korean time

function pathOf(p) {
  const k = kst(p.t), hms = k.slice(11, 19).replace(/:/g, '');
  return `${ROOT}${k.slice(0, 10)}/${hms}.${p.id}.${p.score}.${p.dur}.${Buffer.from(p.name, 'utf8').toString('base64url')}.json`;
}
function parse(pathname) {
  const m = /^cana-six-jars\/plays\/(\d{4}-\d{2}-\d{2})\/(\d{6})\.([A-Za-z0-9_-]+)\.(\d+)\.(\d+)\.([A-Za-z0-9_-]*)\.json$/.exec(pathname);
  if (!m) return null;
  const [, day, hms, id, score, dur, b64] = m;
  let name = '';
  try { name = Buffer.from(b64, 'base64url').toString('utf8'); } catch { /* keep it blank */ }
  return { day, time: `${hms.slice(0, 2)}:${hms.slice(2, 4)}:${hms.slice(4, 6)}`, name: name || '손님', score: Number(score), dur: Number(dur), id };
}

async function save(raw) {
  const ok = [], rejected = [], failed = [];
  for (const r of raw) {
    const id = String((r && r.id) ?? ''), score = Number(r && r.score), dur = Math.round(Number(r && r.dur));
    if (!ID.test(id) || !Number.isInteger(score) || score < 0 || score > MAX_SCORE) { rejected.push(id); continue; }
    const p = { id, score, dur: Number.isFinite(dur) ? Math.min(MAX_DUR, Math.max(0, dur)) : 0, name: text(r.name, 14) || '손님', t: stamp(r.at) };
    try {
      // the same play sent again has the same name, so it lands on the same file
      await put(pathOf(p), JSON.stringify({ ...p, at: new Date(p.t).toISOString() }), {
        access: 'private', contentType: 'application/json', allowOverwrite: true, cacheControlMaxAge: 60
      });
      ok.push(id);
    } catch (e) {
      console.error('[plays]', e);
      failed.push({ id, error: errText(e) });
    }
  }
  return { ok, rejected, failed };
}

async function read(q) {
  const day = DAY.test(q.get('day') || '') ? q.get('day') : '';
  const from = HM.test(q.get('from') || '') ? q.get('from') : '', to = HM.test(q.get('to') || '') ? q.get('to') : '';
  const rows = [];
  let cursor;
  do {
    const r = await list({ prefix: ROOT + (day ? day + '/' : ''), limit: 1000, cursor });
    for (const b of r.blobs) { const p = parse(b.pathname); if (p) rows.push(p); }
    cursor = r.hasMore ? r.cursor : undefined;
  } while (cursor);
  const keep = rows.filter(p => (!from || p.time.slice(0, 5) >= from) && (!to || p.time.slice(0, 5) < to));
  keep.sort((a, b) => (a.day + a.time).localeCompare(b.day + b.time) || a.id.localeCompare(b.id));
  return { day, from, to, plays: keep };
}

const cell = v => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
function csv(r) {
  const head = ['번호', '날짜', '시각', '이름', '점수', '플레이 시간(초)', '기록 ID'];
  const lines = r.plays.map((p, k) => [k + 1, p.day, p.time, p.name, p.score, p.dur, p.id].map(cell).join(','));
  return '﻿' + [head.join(','), ...lines].join('\r\n') + '\r\n';
}

export default {
  async fetch(request) {
    try {
      if (request.method === 'GET') {
        const q = new URL(request.url).searchParams, r = await read(q);
        // a few seconds at the edge, so a page left open or a reload doesn't list the store every time
        const cache = { 'cache-control': 'public, max-age=0, s-maxage=15' };
        if (q.get('format') === 'csv') {
          return new Response(csv(r), { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="plays-${r.day || 'all'}.csv"`, ...cache } });
        }
        const n = r.plays.length, sum = r.plays.reduce((s, p) => s + p.score, 0), dsum = r.plays.reduce((s, p) => s + p.dur, 0);
        return json({ ...r, count: n, scoreAvg: n ? Math.round(sum / n * 10) / 10 : 0, scoreMax: n ? Math.max(...r.plays.map(p => p.score)) : 0, durAvg: n ? Math.round(dsum / n) : 0 }, 200, cache);
      }
      if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);
      const key = process.env.BOARD_KEY;
      if (key && request.headers.get('x-board-key') !== key) return json({ error: 'wrong key' }, 401);
      const body = await request.text();
      if (body.length > MAX_BODY) return json({ error: 'too large' }, 413);
      let raw = null;
      try { const b = JSON.parse(body); raw = Array.isArray(b && b.plays) ? b.plays.slice(0, MAX_BATCH) : null; } catch { /* not JSON */ }
      if (!raw) return json({ error: 'expected { plays: [...] }' }, 400);
      const r = await save(raw);
      // all of them failed to write: say so as an error, so the device keeps them and tries again
      return json(r, r.failed.length && !r.ok.length ? 503 : 200);
    } catch (e) {
      console.error('[plays]', e);
      return json({ error: 'server error', detail: errText(e) }, 500);
    }
  }
};
