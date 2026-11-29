// 여섯 항아리 — the shared leaderboard.
//
// One JSON file in a private Vercel Blob store holds every group and every score:
//   { version: 1, groups: [{ id, name, at }], scores: [{ id, group, name, score, perfect, overflow, tong, events, levels, at }] }
//
// GET  /api/board                 → the whole file
// POST /api/board  { ops: [...] } → applies a batch in one read-modify-write and returns the whole file
//   { type: 'group', id, name, at }  a new group (ignored if the id exists; a name already in use gets " 2", " 3", ...)
//   { type: 'score', rec: {...} }    a finished play (ignored if its id exists, so a retried save is never counted twice)
//   { type: 'init' }                 creates the file if it doesn't exist yet (writes nothing otherwise)
//   { type: 'probe' }  (alone)       a check of the store, on a file of its own (the board is never touched): a plain
//                                    write, a fresh read, then a conditional write like the board's; reports each step
//                                    and its error. At most once a minute (each write is an advanced operation)
//
// A write only succeeds if the file is still the version that was read (its ETag); if another device saved in
// between, the batch is applied again to the newer file. Every write is one "advanced operation" of the Blob plan
// (Hobby: 2,000 a month), so a batch with nothing new in it writes nothing.
//
// Optional: with the environment variable BOARD_KEY set, POST needs the same value in the x-board-key header.
import { get, put, BlobPreconditionFailedError } from '@vercel/blob';

const PATH = 'cana-six-jars/board.json', PROBE = 'cana-six-jars/probe.json';
const MAX_SCORE = 900;            // 150 per jar × 6
const MAX_GROUPS = 60, MAX_SCORES = 20000, MAX_OPS = 200, MAX_BODY = 64 * 1024;
const ID = /^[A-Za-z0-9_-]{3,40}$/;

const now = () => new Date().toISOString();
const fresh = () => ({ version: 1, groups: [{ id: 'main', name: '기본', at: now() }], scores: [] });
const reply = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});

async function load() {
  // useCache: false → the newest copy, not one the CDN may keep for up to a minute after the last write
  const r = await get(PATH, { access: 'private', useCache: false });
  if (!r || r.statusCode !== 200) return { data: fresh(), etag: null };
  const data = JSON.parse(await new Response(r.stream).text());
  if (!Array.isArray(data.groups)) data.groups = [];
  if (!Array.isArray(data.scores)) data.scores = [];
  if (!data.groups.some(g => g.id === 'main')) data.groups.unshift({ id: 'main', name: '기본', at: now() });
  return { data, etag: r.blob.etag };
}

// ---- cleaning what devices send
const text = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
const int = (v, lo, hi) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo; };
const tenth = (v, lo, hi) => { const n = Math.round(Number(v) * 10) / 10; return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo; };
function stamp(at) {
  // when the play ended, as the device says (it orders tied scores), within reason
  const t = Date.parse(at), n = Date.now();
  return new Date(Number.isFinite(t) && t <= n + 5 * 60e3 && t >= n - 60 * 864e5 ? t : n).toISOString();
}
function uniqueName(name, taken) {
  if (!taken.has(name)) return name;
  const base = name.replace(/\s+\d+$/, '') || name;
  for (let k = 2; ; k++) { const suf = ` ${k}`, c = base.slice(0, 16 - suf.length).trim() + suf; if (!taken.has(c)) return c; }
}

function apply(data, ops) {
  let changed = false; const rejected = [];
  const gids = new Set(data.groups.map(g => g.id)), sids = new Set(data.scores.map(s => s.id));
  for (const op of ops) {
    if (op && op.type === 'group') {
      const id = String(op.id ?? ''), name = text(op.name, 16);
      if (gids.has(id)) continue;
      if (!ID.test(id) || !name || data.groups.length >= MAX_GROUPS) { rejected.push(id); continue; }
      data.groups.push({ id, name: uniqueName(name, new Set(data.groups.map(g => g.name))), at: stamp(op.at) });
      gids.add(id); changed = true;
    } else if (op && op.type === 'score') {
      const r = op.rec || {}, id = String(r.id ?? '');
      if (sids.has(id)) continue;
      const score = Number(r.score), group = String(r.group ?? 'main'), name = text(r.name, 14);
      if (!ID.test(id) || !gids.has(group) || !name || !Number.isInteger(score) || score < 0 || score > MAX_SCORE || data.scores.length >= MAX_SCORES) { rejected.push(id); continue; }
      data.scores.push({
        id, group, name, score,
        perfect: int(r.perfect, 0, 6), overflow: int(r.overflow, 0, 6), tong: tenth(r.tong, 0, 100), events: int(r.events, 0, 9999),
        levels: (Array.isArray(r.levels) ? r.levels : []).slice(0, 6).map(v => tenth(v, 0, 200)),
        at: stamp(r.at)
      });
      sids.add(id); changed = true;
    } else if (!(op && op.type === 'init')) rejected.push(null);
  }
  return { changed, rejected };
}

const wait = ms => new Promise(r => setTimeout(r, ms));
// what went wrong, short (the Blob SDK's messages name the problem, never the token)
const errText = e => `${(e && e.name) || 'Error'}: ${String((e && e.message) || e).slice(0, 240)}`;

async function probe() {
  const out = { at: now(), steps: [] };
  const step = async (name, f) => {
    const t = Date.now();
    try { const v = await f(); out.steps.push({ name, ok: true, ms: Date.now() - t }); return v; }
    catch (e) { out.steps.push({ name, ok: false, ms: Date.now() - t, error: errText(e) }); throw e; }
  };
  const opts = { access: 'private', contentType: 'application/json', cacheControlMaxAge: 60 };
  try {
    const prev = await step('read', () => get(PROBE, { access: 'private', useCache: false }));
    if (prev && prev.statusCode === 200) {
      const last = JSON.parse(await new Response(prev.stream).text());
      if (Date.now() - Date.parse(last.at) < 60e3) return { probe: 'recent', last };
    }
    await step('write', () => put(PROBE, JSON.stringify(out), { ...opts, allowOverwrite: true }));
    const r = await step('reread', () => get(PROBE, { access: 'private', useCache: false }));
    out.probe = 'ok';
    await step('write-if-match', () => put(PROBE, JSON.stringify(out), { ...opts, ifMatch: r.blob.etag }));
  } catch (e) { out.probe = 'fail'; }
  return out;
}

export default {
  async fetch(request) {
    try {
      if (request.method === 'GET') return reply((await load()).data);
      if (request.method !== 'POST') return reply({ error: 'method not allowed' }, 405);

      const key = process.env.BOARD_KEY;
      if (key && request.headers.get('x-board-key') !== key) return reply({ error: 'wrong key' }, 401);
      const body = await request.text();
      if (body.length > MAX_BODY) return reply({ error: 'too large' }, 413);
      let ops = null;
      try { const b = JSON.parse(body); ops = Array.isArray(b && b.ops) ? b.ops.slice(0, MAX_OPS) : null; } catch { /* not JSON */ }
      if (!ops) return reply({ error: 'expected { ops: [...] }' }, 400);
      if (ops.length === 1 && ops[0] && ops[0].type === 'probe') return reply(await probe());

      for (let attempt = 0; attempt < 6; attempt++) {
        const { data, etag } = await load();
        let { changed, rejected } = apply(data, ops);
        // { type: 'init' } writes the file if it doesn't exist yet (a first write, e.g. to check the store after deploying)
        if (!etag && ops.some(op => op && op.type === 'init')) changed = true;
        if (!changed) return reply({ ...data, rejected });
        try {
          // ifMatch: only if nobody wrote since we read; the very first write instead refuses to overwrite
          await put(PATH, JSON.stringify(data), {
            access: 'private', contentType: 'application/json', cacheControlMaxAge: 60,
            ...(etag ? { ifMatch: etag } : { allowOverwrite: false })
          });
          return reply({ ...data, rejected });
        } catch (e) {
          // someone else saved first (or created the file first): read again and apply the batch to the newer file;
          // any other failure (no store connected, a full plan, ...) is a real error
          if (etag ? !(e instanceof BlobPreconditionFailedError) : !(await load()).etag) throw e;
          await wait(60 + Math.random() * 200 * (attempt + 1));
        }
      }
      return reply({ error: 'busy, try again' }, 503);
    } catch (e) {
      console.error('[board]', e);
      return reply({ error: 'server error', detail: errText(e) }, 500);
    }
  }
};
