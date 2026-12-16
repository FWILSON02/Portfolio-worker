// The widget snapshot the app sends (buildMoveSnapshot in docs/sync.js), read back by the Worker's maths (move.js):
// together they must give the hero's Today %, and the app must resend only when holdings change, not when prices move.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { computeMove, validSnapshot } from '../move.js';

const { loadApp } = createRequire(import.meta.url)('./load.cjs');
const { app } = loadApp();

const ccy = { 'VUAG.L': 'GBX', 'C': 'USD', 'HSBA.L': 'GBX', 'EQGB.L': 'GBP' };
const holdingsAt = (vuag, c, fx, dirty, units = 300) => [
  { ticker: 'VUAG.L', account: 'ISA', units, marketValue: units * vuag / 100, hasLiveSpot: true },
  { ticker: 'C', account: 'Custody', units: 50, marketValue: 50 * c / fx, hasLiveSpot: true, isExternalCustody: true },
  { ticker: 'TN28', account: 'GIA', units: 10000, nominal: 10000, marketValue: 10000 * dirty / 100, valuationMethod: 'gilt_market_dirty', giltSpot: { dirty } },
  { ticker: 'MMF', account: 'GIA', units: 1, marketValue: 5000, hasLiveSpot: false },          // no live price: still
];
const plans = [
  { ticker: 'HSBA.L', category: 'RSU', units: 400, valueGBP: 400 * 11.5, institution: 'HSBC', planId: 'r1' },
  { ticker: 'HSBA.L', category: 'OPTION', units: 900, strikePrice: 9, totalContractMonths: 36, elapsedMonths: 12, accruedCash: 2000, accruedBonus: 0,
    valueGBP: 2000 + 300 * (11.5 - 9), institution: 'HSBC', planId: 's1' },
];
const cash = 3000;
const totalAt = hs => hs.reduce((s, h) => s + h.marketValue, 0) + plans.reduce((s, p) => s + p.valueGBP, 0) + cash;

test('the snapshot holds shares and prices only, and the Worker turns it into the hero\'s Today %', () => {
  const hs = holdingsAt(9000, 100, 1.25, 99);
  const total = totalAt(hs);
  const snap = JSON.parse(JSON.stringify(app.buildMoveSnapshot({ holdings: hs, plans,
    restrictedPositions: [{ underlyingTicker: 'HSBA.L', currentPriceGBP: 11.5 }], total, tickerCurrencyMap: ccy, now: 1 })));
  assert.equal(validSnapshot(snap), true);
  assert.equal(snap.lines.length, 5);                       // MMF has no live price, so it is part of the still rest
  assert.ok(Math.abs(snap.s - (5000 + cash) / total) < 1e-12);
  assert.ok(!JSON.stringify(snap).includes(String(total)), 'no £ total');

  // Next day: VUAG 9000 → 9090p, C 100 → 97 $ (GBP/USD 1.25 → 1.24), TN28 99 → 99.2, HSBA 1150 → 1127p.
  const q = (prev, live) => ({ live, session: '2026-12-16', closes: [['2026-12-15', prev], ['2026-12-16', live]] });
  const m = computeMove(snap, { 'VUAG.L': q(9000, 9090), 'C': q(100, 97), 'GBPUSD=X': q(1.25, 1.24), 'HSBA.L': q(1150, 1127) },
    { TN28: { live: 99.2, prev: 99, session: '2026-12-16' } });
  const sp = p => 2000 + 300 * Math.max(0, p - 9);
  const today = 300 * 0.9 + 50 * (97 / 1.24 - 100 / 1.25) + 10000 * 0.002 + 400 * (11.27 - 11.5) + sp(11.27) - sp(11.5);
  assert.ok(Math.abs(m.pct - today / total) < 1e-12, m.pct + ' vs ' + today / total);   // prices at snapshot = prev close
  assert.equal(m.best.n, 'VUAG');
  assert.equal(m.worst.n, 'HSBC');
});

test('prices moving do not resend; a trade does', () => {
  const ctx = (hs, px) => app.buildMoveSnapshot({ holdings: hs, plans, restrictedPositions: [{ underlyingTicker: 'HSBA.L', currentPriceGBP: px }],
    total: totalAt(hs) - plans.reduce((s, p) => s + p.valueGBP, 0) + 400 * px + 2000 + 300 * Math.max(0, px - 9), tickerCurrencyMap: ccy });
  const sent = ctx(holdingsAt(9000, 100, 1.25, 99), 11.5);
  // Plans' £ values follow the price too.
  const later = px => plans.map(p => p.category === 'RSU' ? { ...p, valueGBP: 400 * px } : { ...p, valueGBP: 2000 + 300 * Math.max(0, px - 9) });
  const moved = app.buildMoveSnapshot({ holdings: holdingsAt(9400, 92, 1.3, 98.5), plans: later(12.1),
    restrictedPositions: [{ underlyingTicker: 'HSBA.L', currentPriceGBP: 12.1 }],
    total: totalAt(holdingsAt(9400, 92, 1.3, 98.5)) - plans.reduce((s, p) => s + p.valueGBP, 0) + later(12.1).reduce((s, p) => s + p.valueGBP, 0),
    tickerCurrencyMap: ccy });
  assert.equal(app.moveSnapshotChanged(sent, moved), false);
  const traded = ctx(holdingsAt(9000, 100, 1.25, 99, 330), 11.5);
  assert.equal(app.moveSnapshotChanged(sent, traded), true);
});
