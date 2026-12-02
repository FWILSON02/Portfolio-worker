// The performance engine (docs/performance.js): the pure calculations PortfolioApp wraps in useMemo.
// Every figure here is made up: the repo is public.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./load.cjs');

const { app } = loadApp();

test('priceAt takes the latest close on or before the date', () => {
    const s = [{ date: '2025-01-01', close: 10 }, { date: '2025-01-08', close: 12 }, { date: '2025-01-15', close: 11 }];
    assert.equal(app.priceAt(s, '2025-01-10'), 12);
    assert.equal(app.priceAt(s, '2025-01-15'), 11);
    assert.equal(app.priceAt(s, '2024-12-31'), null);
    assert.equal(app.priceAt(null, '2025-01-10'), null);
});

test('gbpusdAt uses that day\'s close, else the current rate', () => {
    const at = app.makeGbpusdAt({ 'GBPUSD=X': [{ date: '2025-01-01', close: 1.25 }] }, 1.3);
    assert.equal(at('2025-02-01'), 1.25);
    assert.equal(at('2024-06-01'), 1.3);
});

test('gbpusdInfo prefers the live quote, then the stored close, and never invents a rate', () => {
    const prices = { 'GBPUSD=X': [{ date: '2025-01-01', close: 1.25 }] };
    assert.deepEqual(JSON.parse(JSON.stringify(app.computeGbpusdInfo({ prices, livePrices: { 'GBPUSD=X': 1.3 } }))), { rate: 1.3, source: 'live' });
    assert.equal(app.computeGbpusdInfo({ prices, livePrices: {} }).rate, 1.25);
    assert.deepEqual(JSON.parse(JSON.stringify(app.computeGbpusdInfo({ prices: {}, livePrices: {} }))), { rate: null, source: 'none' });
});

test('date spine is daily (weekdays) for the last DAILY_HISTORY_DAYS and weekly before', () => {
    const today = new Date('2026-10-28T12:00:00Z');
    const dates = app.computeWeeklyDates({ inception: '2022-01-03', today });
    const cut = new Date(today); cut.setDate(cut.getDate() - app.DAILY_HISTORY_DAYS);
    const cutS = cut.toISOString().slice(0, 10);
    const gap = (a, b) => (Date.parse(b) - Date.parse(a)) / 864e5;
    const recent = dates.filter(d => d > cutS);
    assert.ok(recent[0] <= '2025-10-28', '1Y chart starts on a daily row');
    recent.slice(1).forEach((d, i) => assert.ok(gap(recent[i], d) <= 3, recent[i] + ' -> ' + d + ' is a daily step'));
    const old = dates.filter(d => d < '2025-01-01' && !d.endsWith('-12-31') && !d.endsWith('-12-30') && !d.endsWith('-12-29'));
    assert.ok(old.slice(1).every((d, i) => gap(old[i], d) === 7), 'weekly before the daily window');
});

test('risk needs at least three weekly points', () => {
    assert.equal(app.computeRisk({ performanceChart: [], cashRate: 0.04 }), null);
});

test('weekly dates end on a weekday and start at inception', () => {
    const today = new Date('2025-03-12T12:00:00Z');
    const dates = app.computeWeeklyDates({ inception: '2025-01-01', today });
    assert.ok(dates.length > 5);
    assert.equal(dates[dates.length - 1], '2025-03-12');
    assert.ok(dates.every((d, i) => i === 0 || d > dates[i - 1]), 'dates ascend');
});

test('All line: a holding with no history is a straight line between its trade prices and today', () => {
    const tr = (d, cat, q, v) => ({ instrument: { ticker: 'XMM' }, category: cat, quantity: String(q), value: v, parsedDate: new Date(d + 'T00:00:00Z') });
    const out = app.buildInterpolatedSeries({ ledger: [tr('2025-01-01', 'buy', 100, -100), tr('2025-01-11', 'sell', 50, 60)],
        resolvedPricesMap: {}, todayPx: {}, todayStr: '2025-01-20' });
    const at = d => out.XMM.find(r => r.date === d).close;
    assert.equal(at('2025-01-01'), 1);
    assert.ok(Math.abs(at('2025-01-06') - 1.1) < 1e-9);
    assert.equal(at('2025-01-11'), 1.2);
    assert.equal(at('2025-01-20'), 1.2);          // flat after the last known price
});

test('All line: a gilt is priced from its giltsyield history, with coupons put back (total return)', () => {
    const registry = { TGX: { couponRate: 0.01, maturityDate: '2030-06-30', couponMonths: [6, 12], couponDays: [30, 31] } };
    const giltHistory = { px: { TGX: {
        '2025-06-13': { dirty: 99.0, ex: false },
        '2025-06-27': { dirty: 98.6, ex: true },    // ex-dividend: the 30 Jun coupon (0.5 per £100) is off the price
        '2025-07-04': { dirty: 98.6, ex: false },
    } } };
    const out = app.buildInterpolatedSeries({ ledger: [], resolvedPricesMap: {}, giltHistory, registry, todayPx: {}, todayStr: '2025-07-04' });
    const at = d => out.TGX.find(r => r.date === d).close;
    assert.ok(Math.abs(at('2025-07-04') - 0.986) < 1e-9);      // the latest price is the market's
    assert.ok(Math.abs(at('2025-06-27') - 0.986) < 1e-9);      // already ex: no adjustment, so no fake fall at the ex date
    assert.ok(Math.abs(at('2025-06-13') - 0.985) < 1e-9);      // before ex: lowered by the coupon
});

test('All line: gilt history asks for every Friday held and each trade date', () => {
    const reg = app.GILT_LADDER_REGISTRY;
    reg.TGW = { couponRate: 0.01, maturityDate: '2030-01-01', couponMonths: [1, 7], couponDays: [1, 1] };
    const t = (d, cat, q) => ({ instrument: { ticker: 'TGW' }, category: cat, quantity: String(q), parsedDate: new Date(d + 'T00:00:00Z') });
    const w = app.gyHistoryWanted([t('2025-01-07', 'buy', 100), t('2025-01-22', 'sell', 100)], '2025-03-01');
    assert.deepEqual(JSON.parse(JSON.stringify(w.TGW)), ['2025-01-07', '2025-01-10', '2025-01-17', '2025-01-22']);
    delete reg.TGW;
});

test('All line: a gilt is not left on the flat trade-price series computeResolvedPrices gives unpriced tickers', () => {
    // Regression (PR #136): every unpriced ticker already had a 'tx-derived' series, so the gilt was never re-priced and the
    // All line and Analyse held its value at cost (Held return +0.0%).
    const buy = { instrument: { ticker: 'TGY' }, category: 'buy', quantity: '1000', value: -900, parsedDate: new Date('2025-01-03T00:00:00Z') };
    const { resolvedPricesMap, proxyMeta } = app.computeResolvedPrices({ prices: {}, enriched: [buy], tickerCurrencyMap: { TGY: 'GBP' },
        gbpusdAt: () => 1.25, liveAt: null, livePrices: {}, liveQuoteSessionDates: {}, liveDailyCloses: {} });
    assert.ok(resolvedPricesMap.TGY && proxyMeta.TGY.synthetic, 'the flat trade-price series exists');
    const out = app.buildInterpolatedSeries({ ledger: [buy], resolvedPricesMap, proxyMeta, todayPx: { TGY: 0.95 }, todayStr: '2025-01-13' });
    assert.ok(out.TGY, 'the gilt gets its own series');
    assert.ok(Math.abs(out.TGY.find(r => r.date === '2025-01-08').close - 0.925) < 1e-9);
    assert.equal(out.TGY[out.TGY.length - 1].close, 0.95);
});
