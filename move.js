// Portfolio day move for the Home Screen widget.
//
//   PUT /move  (the app, with the BACKUP_TOKEN)  stores a scale-free snapshot of the portfolio:
//       { v: 1, at, s, lines: [{ id, n, t | g, c, r, a, b, k }], gy? }
//     Every amount is a share of the hero total at `at`, so no £ value is ever sent or stored.
//     A line is worth  b + a × max(0, ρ − k)  where ρ = price now / r (r = the price at `at`, in £; for a gilt, the dirty
//     price per £100). A holding or an RSU has b = k = 0; a Sharesave option has k = strike / r and b = its saved cash.
//     s is the rest (cash, liquid pay, anything with no live price): it does not move.
//     t = Yahoo ticker quoted in c (GBX, GBP or USD, as the app prices it), g = gilt ticker (priced from giltsyield.com with the key `gy` the app sends), n = the widget's label.
//   GET /move  (the widget; no Origin, no token) returns only percentages:
//       { pct, session, top: [{n, pct} × 3], best: {n, pct}, worst: {n, pct}, bench: {n, pct, session}, open, at, snapAt }
//     Weights never leave the Worker: no per-holding contribution is returned, only each mover's own % move.
//
// The maths is the app's hero Today: each line's move from the previous session's close to the latest price, in £ (USD
// lines at the previous session's GBP/USD), summed and divided by the previous total. A line whose market has not
// reached the latest session any line is on (Citi on a London morning, a gilt before giltsyield.com publishes) is held
// back and adds no move, as in the app (latestTodaySession).

const SNAP_KEY = 'move:snapshot';
const RESULT_TTL = 300;              // s: one computation serves every widget refresh in 5 minutes
const GILT_TTL = 3600;               // s: giltsyield.com publishes about one price a day
const MAX_LINES = 80;
const BENCH = { t: '^SP500TR', n: 'S&P 500' };   // the app's chart benchmark (SPXT), in £
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';

const fin = x => typeof x === 'number' && Number.isFinite(x);

export function validSnapshot(o) {
  if (!o || o.v !== 1 || !fin(o.at) || !fin(o.s) || o.s < -1 || o.s > 2 || !Array.isArray(o.lines)) return false;
  if (o.lines.length > MAX_LINES) return false;
  if (o.gy != null && (typeof o.gy !== 'string' || !/^[\w-]{6,200}$/.test(o.gy))) return false;
  return o.lines.every(l => l && typeof l.id === 'string' && l.id.length <= 80
    && typeof l.n === 'string' && l.n.length >= 1 && l.n.length <= 12
    && ((typeof l.t === 'string' && /^[\w.^=-]{1,20}$/.test(l.t)) !== (typeof l.g === 'string' && /^[A-Z0-9]{2,8}$/.test(l.g)))
    && (l.g ? l.c == null : ['GBX', 'GBP', 'USD'].includes(l.c))
    && fin(l.r) && l.r > 0 && fin(l.a) && fin(l.b) && fin(l.k) && l.a >= 0 && l.k >= 0);
}

// ── Prices ──
const dayAt = (sec, off) => new Date((sec + (off || 0)) * 1000).toISOString().slice(0, 10);

// Yahoo daily chart → { live, session, closes: [[date, close]], open }
export function parseChart(j, nowSec) {
  const r = j && j.chart && j.chart.result && j.chart.result[0];
  const m = r && r.meta;
  if (!m || !fin(m.regularMarketPrice) || m.regularMarketPrice <= 0 || !fin(m.regularMarketTime)) return null;
  const off = m.gmtoffset || 0;
  const ts = r.timestamp || [], cl = (r.indicators && r.indicators.quote && r.indicators.quote[0] && r.indicators.quote[0].close) || [];
  const closes = [];
  ts.forEach((t, i) => { if (fin(cl[i]) && cl[i] > 0) closes.push([dayAt(t, off), cl[i]]); });
  const reg = m.currentTradingPeriod && m.currentTradingPeriod.regular;
  const open = !!(reg && nowSec >= reg.start && nowSec < reg.end);
  return { live: m.regularMarketPrice, session: dayAt(m.regularMarketTime, off), closes, open };
}
const closeOnOrBefore = (q, date) => { let c = null; for (const [d, v] of q.closes) if (d <= date) c = v; return c; };

async function yahoo(t, nowSec) {
  try {
    const res = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(t) + '?range=5d&interval=1d',
      { headers: { 'User-Agent': UA, 'Accept': 'application/json' } });
    if (!res.ok) return null;
    return parseChart(await res.json(), nowSec);
  } catch { return null; }
}

// giltsyield.com, as the app reads it (gyParseBondPrice / fetchGiltsyieldPrices in docs/providers.js).
const gyDow = iso => new Date(iso + 'T12:00:00Z').getUTCDay();
const gyAdd = (iso, n) => new Date(Date.parse(iso + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const gyPrevWeekday = iso => { let d = gyAdd(iso, -1); while (gyDow(d) === 0 || gyDow(d) === 6) d = gyAdd(d, -1); return d; };
export function gyParse(o, iso) {
  const m = o && /^(\d{4}-\d{2}-\d{2})[ T]\d{2}:\d{2}/.exec(String(o.updated_at || ''));
  if (!m) return null;
  const dirty = Number(o.market_dirty_price != null ? o.market_dirty_price : o.dirty_price);
  if (!(dirty >= 50 && dirty <= 130)) return null;
  let session = m[1] < iso ? m[1] : iso;
  while (gyDow(session) === 0 || gyDow(session) === 6) session = gyAdd(session, -1);
  return { session, dirty };
}
export function londonDate(ms) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}
async function gilt(g, key, nowMs) {
  const get = async iso => {
    try {
      const res = await fetch('https://giltsyield.com/api/bond/price/' + encodeURIComponent(g) + '/' + iso + '/?apikey=' + encodeURIComponent(key),
        { headers: { 'User-Agent': UA, 'Accept': 'application/json' } });
      return res.ok ? gyParse(await res.json(), iso) : null;
    } catch { return null; }
  };
  const today = londonDate(nowMs);
  let cur = await get(today);
  if (!cur) return null;
  const prevISO = gyPrevWeekday(cur.session);
  const [again, p] = await Promise.all([cur.session < today ? get(cur.session) : null, get(prevISO)]);
  if (again && again.session === cur.session) cur = again;
  return { live: cur.dirty, session: cur.session, prev: p && p.session === prevISO ? p.dirty : null };
}
async function cached(name, ttl, make) {
  const cache = globalThis.caches && globalThis.caches.default;
  const key = 'https://move.internal/' + encodeURIComponent(name);
  if (cache) { const hit = await cache.match(key); if (hit) return hit.json(); }
  const val = await make();
  if (cache && val != null) await cache.put(key, new Response(JSON.stringify(val), { headers: { 'Cache-Control': 'max-age=' + ttl } }));
  return val;
}

// ── The day move ──
const value = (l, rho) => l.b + l.a * Math.max(0, rho - l.k);

export function computeMove(snap, quotes, gilts, nowMs) {
  const fx = quotes['GBPUSD=X'];
  const priced = snap.lines.map(l => {
    if (l.g) {
      const q = gilts[l.g];
      if (!q || !fin(q.live)) return { l };
      return { l, session: q.session, now: q.live / l.r, prev: fin(q.prev) ? q.prev / l.r : null };
    }
    const q = quotes[l.t];
    if (!q) return { l };
    const before = q.closes.filter(c => c[0] < q.session).pop();
    const prevRaw = before ? before[1] : null;
    let now, prev = null;
    if (l.c === 'USD') {
      if (!fx) return { l };
      const fxPrev = before && closeOnOrBefore(fx, before[0]);
      now = q.live / fx.live / l.r;
      if (prevRaw != null && fxPrev) prev = prevRaw / fxPrev / l.r;
    } else {
      const f = l.c === 'GBX' ? 0.01 : 1;
      now = q.live * f / l.r;
      if (prevRaw != null) prev = prevRaw * f / l.r;
    }
    if (!(now > 0.5 && now < 2)) return { l };      // not this line's price (wrong unit or ticker): leave it still
    return { l, session: q.session, now, prev };
  });
  const sessions = priced.filter(p => p.session && p.prev != null).map(p => p.session);
  if (!sessions.length) return null;
  const latest = sessions.sort().pop();
  let prevT = snap.s, nowT = snap.s;
  const groups = new Map();
  for (const p of priced) {
    const moving = p.session === latest && p.prev != null;
    const vn = value(p.l, p.now != null ? p.now : 1);
    const vp = moving ? value(p.l, p.prev) : vn;
    nowT += vn; prevT += vp;
    if (!moving) continue;
    const key = p.l.t || p.l.g;
    const g = groups.get(key) || { n: p.l.n, a: 0, d: 0, p: 0 };
    if (p.l.a > g.a) { g.a = p.l.a; g.n = p.l.n; }
    g.d += vn - vp; g.p += vp;
    groups.set(key, g);
  }
  if (!(prevT > 0)) return null;
  const rows = [...groups.values()].filter(g => g.p > 0).sort((x, y) => y.d - x.d);
  const row = g => g ? { n: g.n, pct: g.d / g.p } : null;
  return {
    pct: (nowT - prevT) / prevT, session: latest,
    best: row(rows[0]), worst: rows.length > 1 ? row(rows[rows.length - 1]) : null,
    // The 3 holdings that moved the portfolio most today, up or down (by £ effect), each with its own % move.
    top: [...rows].sort((x, y) => Math.abs(y.d) - Math.abs(x.d)).slice(0, 3).map(row),
    priced: groups.size, lines: snap.lines.length,
  };
}

export function benchMove(q, fx) {
  if (!q || !fx) return null;
  const before = q.closes.filter(c => c[0] < q.session).pop();
  const fxPrev = before && closeOnOrBefore(fx, before[0]);
  if (!before || !fxPrev) return null;
  return { n: BENCH.n, pct: (q.live / fx.live) / (before[1] / fxPrev) - 1, session: q.session };
}

export async function moveGet(env, nowMs = Date.now()) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  const raw = env && env.BACKUPS ? await env.BACKUPS.get(SNAP_KEY) : null;
  let snap = null;
  try { snap = raw && JSON.parse(raw); } catch {}
  // 200, not 404: the iPhone refuses to add a widget whose first request gets a 4xx.
  if (!validSnapshot(snap)) return new Response(JSON.stringify({ pending: true, error: 'no snapshot yet: open the app once' }), { status: 200, headers });
  const out = await cached('result:' + snap.at + ':' + Math.floor(nowMs / 1000 / RESULT_TTL), RESULT_TTL, async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const tickers = new Set(snap.lines.filter(l => l.t).map(l => l.t));
    tickers.add(BENCH.t); tickers.add('GBPUSD=X');
    const quotes = {};
    await Promise.all([...tickers].map(async t => { const q = await yahoo(t, nowSec); if (q) quotes[t] = q; }));
    const gilts = {};
    const gs = [...new Set(snap.lines.filter(l => l.g).map(l => l.g))];
    if (gs.length && snap.gy) await Promise.all(gs.map(async g => {
      const q = await cached('gilt:' + g + ':' + londonDate(nowMs) + ':' + Math.floor(nowMs / 1000 / GILT_TTL), GILT_TTL, () => gilt(g, snap.gy, nowMs));
      if (q) gilts[g] = q;
    }));
    const m = computeMove(snap, quotes, gilts, nowMs);
    if (!m) return null;
    const open = snap.lines.some(l => l.t && quotes[l.t] && quotes[l.t].open);
    return { ...m, bench: benchMove(quotes[BENCH.t], quotes['GBPUSD=X']), open, at: nowMs, snapAt: snap.at };
  });
  if (!out) return new Response(JSON.stringify({ error: 'no prices' }), { status: 503, headers });
  return new Response(JSON.stringify(out), { status: 200, headers });
}

export async function movePut(request, env) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  const body = await request.text();
  if (body.length > 64 * 1024) return new Response('{"error":"too large"}', { status: 413, headers });
  let o;
  try { o = JSON.parse(body); } catch { return new Response('{"error":"not JSON"}', { status: 400, headers }); }
  if (!validSnapshot(o)) return new Response('{"error":"not a move snapshot"}', { status: 400, headers });
  await env.BACKUPS.put(SNAP_KEY, JSON.stringify(o));
  return new Response(JSON.stringify({ ok: true, lines: o.lines.length }), { status: 200, headers });
}
