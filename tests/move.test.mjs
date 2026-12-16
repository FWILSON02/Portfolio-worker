// The widget's day move (move.js): the Worker's maths must equal the app's hero Today, from percentages alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../index.js';
import { computeMove, benchMove, parseChart, validSnapshot, gyParse } from '../move.js';

const APP = 'https://fwilson02.github.io';
const q = (session, prevDate, prev, live, open = false) => ({ live, session, closes: [[prevDate, prev], [session, live]], open });
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, a + ' vs ' + b);

// A portfolio in £, priced as the app prices it, then the same thing as shares of the total.
const T = 100000;
const hsbaUnits = 2000, hsbaRef = 11.546;                 // GBX quote 1154.6
const cUnits = 100, cRefUsd = 100, fxRef = 1.25;           // £80 a share
const giltNom = 20000, giltDirty = 99;                      // per £100
const rsuUnits = 500;                                        // HSBC RSUs
const opt = { pu: 1000, strike: 9.0, cash: 1500 };          // Sharesave on HSBC: £9 strike, £1,500 saved
const lines = [
  { id: 'L:HSBA.L', n: 'HSBA', t: 'HSBA.L', c: 'GBX', r: hsbaRef, a: hsbaUnits * hsbaRef / T, b: 0, k: 0 },
  { id: 'L:C', n: 'C', t: 'C', c: 'USD', r: cRefUsd / fxRef, a: cUnits * cRefUsd / fxRef / T, b: 0, k: 0 },
  { id: 'G:TN28', n: 'TN28', g: 'TN28', r: giltDirty, a: giltNom * giltDirty / 100 / T, b: 0, k: 0 },
  { id: 'P:rsu', n: 'HSBC', t: 'HSBA.L', c: 'GBX', r: hsbaRef, a: rsuUnits * hsbaRef / T, b: 0, k: 0 },
  { id: 'P:saye', n: 'HSBC', t: 'HSBA.L', c: 'GBX', r: hsbaRef, a: opt.pu * hsbaRef / T, b: opt.cash / T, k: opt.strike / hsbaRef },
];
const held = hsbaUnits * hsbaRef + cUnits * cRefUsd / fxRef + giltNom * giltDirty / 100 + rsuUnits * hsbaRef
  + opt.cash + opt.pu * Math.max(0, hsbaRef - opt.strike);
const snap = { v: 1, at: 1, s: 1 - held / T, lines };

test('a snapshot is valid only with shares, tickers and a currency', () => {
  assert.equal(validSnapshot(snap), true);
  assert.equal(validSnapshot({ ...snap, lines: [{ ...lines[0], c: 'EUR' }] }), false);
  assert.equal(validSnapshot({ ...snap, lines: [{ ...lines[0], g: 'TN28' }] }), false);
  assert.equal(validSnapshot({ ...snap, gy: 'bad key with spaces' }), false);
});

test('the day % is the app\'s: Σ units × (now − prev close) in £, over the previous total', () => {
  // Prices later: HSBA 1180.2 → 1154.6p, C 98 → 101 $ with GBP/USD 1.26 → 1.27, gilt 98.9 → 99.1.
  const quotes = {
    'HSBA.L': q('2026-12-16', '2026-12-15', 1180.2, 1154.6),
    'C': q('2026-12-16', '2026-12-15', 98, 101),
    'GBPUSD=X': q('2026-12-16', '2026-12-15', 1.26, 1.27),
  };
  const gilts = { TN28: { live: 99.1, prev: 98.9, session: '2026-12-16' } };
  const m = computeMove(snap, quotes, gilts);
  // The app's way, in £ (cash and the rest of the total do not move).
  const px = { h: 11.546, hp: 11.802, c: 101 / 1.27, cp: 98 / 1.26 };
  const sp = p => opt.cash + opt.pu * Math.max(0, p - opt.strike);
  const dHsba = hsbaUnits * (px.h - px.hp), dC = cUnits * (px.c - px.cp), dG = giltNom * (99.1 - 98.9) / 100;
  const dR = rsuUnits * (px.h - px.hp), dO = sp(px.h) - sp(px.hp);
  const today = dHsba + dC + dG + dR + dO;
  const valueNow = T + cUnits * (px.c - cRefUsd / fxRef) + giltNom * (99.1 - giltDirty) / 100;   // the app's hero value now
  close(m.pct, today / (valueNow - today));
  assert.equal(m.session, '2026-12-16');
  // Movers by their £ effect, each shown with its own % move. HSBC's restricted lines and the ledger line are one share.
  assert.equal(m.best.n, 'C');
  assert.equal(m.worst.n, 'HSBA');
  // The top 3 contributors by £ effect either way: HSBC (all 3 lines) −, then C +, then the gilt +.
  const effect = { HSBA: dHsba + dR + dO, C: dC, TN28: dG };
  const want = Object.keys(effect).sort((x, y) => Math.abs(effect[y]) - Math.abs(effect[x]));
  assert.deepEqual(m.top.map(r => r.n), want);
  close(m.top.find(r => r.n === 'HSBA').pct, m.worst.pct);
  close(m.worst.pct, (dHsba + dR + dO) / (hsbaUnits * px.hp + rsuUnits * px.hp + sp(px.hp)));
  assert.equal('a' in m.best || 'd' in m.best, false, 'no weight or £ leaves the Worker');
});

test('a line behind the latest session is held back, as in the app', () => {
  const quotes = {   // London has today's session; New York is still on yesterday's
    'HSBA.L': q('2026-12-16', '2026-12-15', 1180.2, 1154.6),
    'C': q('2026-12-15', '2026-12-12', 95, 98),
    'GBPUSD=X': q('2026-12-16', '2026-12-15', 1.26, 1.27),
  };
  const m = computeMove(snap, quotes, {});
  const held = computeMove({ ...snap, lines: lines.filter(l => l.t !== 'C') , s: snap.s + 0 }, quotes, {});
  assert.notEqual(m.best && m.best.n, 'C');
  assert.equal(m.priced, 1);
  assert.ok(held.pct < 0 && m.pct < 0);
});

test('S&P 500 total return in £: the index over GBP/USD, each at its own close', () => {
  const b = benchMove(q('2026-12-16', '2026-12-15', 15500, 15690.66), q('2026-12-16', '2026-12-15', 1.26, 1.27));
  close(b.pct, (15690.66 / 1.27) / (15500 / 1.26) - 1);
  assert.equal(b.n, 'S&P 500');
});

test('Yahoo chart and giltsyield replies are read by session date', () => {
  const j = { chart: { result: [{ meta: { regularMarketPrice: 1154.6, regularMarketTime: 1797440254, gmtoffset: 0,
    currentTradingPeriod: { regular: { start: 1797408000, end: 1797438600 } } },
    timestamp: [1797321600, 1797408000], indicators: { quote: [{ close: [1180.2, 1154.6] }] } }] } };
  const p = parseChart(j, 1797420000);
  assert.deepEqual(p.closes, [['2026-12-15', 1180.2], ['2026-12-16', 1154.6]]);
  assert.equal(p.session, '2026-12-16');
  assert.equal(p.open, true);
  assert.deepEqual(gyParse({ updated_at: '2026-12-13 17:00', dirty_price: 99 }, '2026-12-14'), { session: '2026-12-11', dirty: 99 });
});

function memoryKV() { const m = new Map(); return { get: async k => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); } }; }

test('PUT /move needs the app\'s site and the backup token; GET /move is open and returns only %', async () => {
  const env = { BACKUPS: memoryKV(), BACKUP_TOKEN: 'secret-token' };
  const put = (headers) => worker.fetch(new Request('https://w.example/move', { method: 'PUT', headers, body: JSON.stringify(snap) }), env);
  assert.equal((await put({ Authorization: 'Bearer secret-token' })).status, 403);
  assert.equal((await put({ Origin: APP, Authorization: 'Bearer nope' })).status, 401);
  assert.equal((await put({ Origin: APP, Authorization: 'Bearer secret-token' })).status, 200);

  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const t = decodeURIComponent(String(url).split('/chart/')[1] || '').split('?')[0];
    const px = { 'HSBA.L': [1180.2, 1154.6], 'C': [98, 101], 'GBPUSD=X': [1.26, 1.27], '^SP500TR': [15500, 15690.66] }[t];
    if (!px) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: px[1], regularMarketTime: 1797440254, gmtoffset: 0 },
      timestamp: [1797321600, 1797408000], indicators: { quote: [{ close: px }] } }] } }));
  };
  try {
    const r = await worker.fetch(new Request('https://w.example/move'), env);
    assert.equal(r.status, 200);
    const o = await r.json();
    assert.ok(Number.isFinite(o.pct) && o.pct < 0);
    assert.equal(o.bench.n, 'S&P 500');
    assert.equal(JSON.stringify(o).includes('"a"'), false);
    assert.equal(o.lines, 5);
  } finally { globalThis.fetch = realFetch; }
});

test('GET /move with no snapshot answers 200 and pending (a 4xx would stop the widget being added)', async () => {
  const r = await worker.fetch(new Request('https://w.example/move'), { BACKUPS: memoryKV() });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).pending, true);
});
