// Render smoke test: loads the real app (docs/) in headless Chromium, restores made-up data through the app's own
// backup restore and CSV upload, then opens every tab, the Cash Flow pages and every Settings section. It fails on any
// uncaught error, any console error, the crash overlay, or an error card from a TabBoundary.
// Nothing touches the network: the app's site and the pinned CDN scripts are served from this checkout and
// node_modules (so the SRI hashes are checked too); every other request fails as if offline.
// Needs Playwright and the four CDN packages: see the Tests workflow. Without them it is skipped locally, and fails in
// CI (SMOKE_REQUIRED=1).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transactionsCsv, backupJson } from './fixtures/smoke-data.mjs';

const require = createRequire(import.meta.url);
const DOCS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs');
const SITE = 'https://fwilson02.github.io/Portfolio-worker/';
const WORKER = 'https://morning-tree-9d1b.fergushastiewilson.workers.dev';
let playwright = null;
try { playwright = require('playwright'); for (const p of ['react', 'react-dom', 'xlsx', 'papaparse']) require.resolve(p + '/package.json'); }
catch (e) { if (process.env.SMOKE_REQUIRED) throw e; playwright = null; }

// Network errors are expected (the test is offline); anything else in the console is a failure.
const EXPECTED = /Failed to load resource|net::ERR_INTERNET_DISCONNECTED|Failed to fetch|NetworkError|Load failed/i;

async function serve(page) {
    await page.route('**/*', async route => {
        const u = new URL(route.request().url());
        if (u.origin + '/Portfolio-worker/' === SITE && u.pathname.startsWith('/Portfolio-worker/')) {
            const file = path.join(DOCS, decodeURIComponent(u.pathname.slice('/Portfolio-worker/'.length)) || 'index.html');
            if (file.startsWith(DOCS) && fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({ path: file });
            return route.fulfill({ status: 404, body: 'not found' });
        }
        const cdn = u.hostname === 'cdn.jsdelivr.net' && /^\/npm\/((?:@[^/]+\/)?[^@/]+)@[^/]+\/(.+)$/.exec(u.pathname);
        if (cdn) return route.fulfill({ path: path.join(path.dirname(require.resolve(cdn[1] + '/package.json')), cdn[2]),
                                        contentType: 'application/javascript', headers: { 'Access-Control-Allow-Origin': '*' } });
        return route.abort('internetdisconnected');
    });
}

test('every screen renders with data, with no errors', { skip: !playwright && 'Playwright not installed', timeout: 180000 }, async t => {
    // SMOKE_CHROME_CHANNEL=chrome (the Tests workflow) uses the installed Google Chrome instead of Playwright's download.
    const browser = await playwright.chromium.launch(process.env.SMOKE_CHROME_CHANNEL ? { channel: process.env.SMOKE_CHROME_CHANNEL } : {});
    t.after(() => browser.close());
    // iPhone 17 size, touch, in a fresh profile (empty IndexedDB and localStorage).
    const ctx = await browser.newContext({ viewport: { width: 402, height: 874 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true,
                                           timezoneId: 'Europe/London', locale: 'en-GB',
                                           // The offline copy (docs/sw.js) would answer the app's requests before serve() sees them; tests/sw-browser.test.mjs covers it.
                                           serviceWorkers: 'block' });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push('uncaught: ' + (e.stack || e.message)));
    page.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) errors.push('console.error: ' + m.text()); });
    await serve(page);

    const dir = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || '/tmp', 'smoke-'));
    const today = new Date();
    fs.writeFileSync(path.join(dir, 'backup.json'), backupJson(today));
    fs.writeFileSync(path.join(dir, 'transactions.csv'), transactionsCsv(today));

    const settle = (ms = 800) => page.waitForTimeout(ms);
    // After each step: no errors so far, no crash overlay, no error card.
    // SMOKE_SHOTS=<folder> saves a screenshot after each step, to see what the test saw.
    let shot = 0;
    const check = async step => {
        if (process.env.SMOKE_SHOTS) await page.screenshot({ path: path.join(process.env.SMOKE_SHOTS, String(++shot).padStart(2, '0') + ' ' + step.replace(/[^\w &-]+/g, '') + '.png') });
        const overlay = await page.locator('#_err').evaluate(el => el.style.display !== 'none' ? el.textContent : '').catch(() => '');
        const cards = await page.locator('[data-tab-error]').evaluateAll(els => els.map(el => el.getAttribute('data-tab-error') + ': ' + el.textContent));
        const found = [...errors, ...(overlay ? ['crash overlay: ' + overlay] : []), ...cards.map(c => 'error card: ' + c)];
        assert.deepEqual(found, [], 'after "' + step + '"');
    };
    const openSettings = async () => { await page.getByRole('button', { name: 'Settings' }).click(); await settle(); };
    const closeSettings = async () => { await page.locator('.settings-sheet button:has(svg)').first().click(); await settle(); };
    const tab = async name => { await page.getByRole('tab', { name }).click(); await settle(1200); await check('open ' + name); };

    // The phone last had prices three hours ago and has failed since: the strip at the top of Investments says so.
    await page.addInitScript(k => { try { localStorage.setItem(k, JSON.stringify({ okAt: Date.now() - 3 * 36e5, failAt: Date.now() - 36e5, fresh: 5, requested: 5 })); } catch (e) {} }, 'feed_health_v1');
    await page.goto(SITE);
    await page.getByRole('tab', { name: 'Investments' }).waitFor();
    await settle(1500);
    await check('load with no data');
    assert.equal(await page.locator('[data-feed-banner]').count(), 1, 'the price-feed strip should show');

    // The Content Security Policy (tools/csp.cjs) is in force: the app ran under it (no "Refused to ..." console errors so
    // far), the Worker and Alpha Vantage may be fetched, and any other host is refused before a request leaves the page.
    const blocked = await page.evaluate(async urls => {
        const seen = [];
        const on = e => seen.push(e.blockedURI);
        document.addEventListener('securitypolicyviolation', on);
        for (const u of urls) { try { await fetch(u); } catch (e) {} }
        await new Promise(r => setTimeout(r, 200));
        document.removeEventListener('securitypolicyviolation', on);
        return seen;
    }, [WORKER + '/backup', 'https://www.alphavantage.co/query', 'https://exfil.example/steal']);
    assert.deepEqual(blocked.map(u => new URL(u).origin), ['https://exfil.example'], 'CSP should refuse only the unknown host');
    errors.splice(0, errors.length, ...errors.filter(e => !/exfil\.example/.test(e)));   // the refusal above is logged as a console error

    // Restore the backup (Estate, Cash Flow, Pay and prices) the way a file restore is done on the phone.
    await openSettings();
    await page.getByRole('button', { name: /^Backup/ }).click();
    await page.locator('.settings-sheet input[type=file][accept^=".json"]').setInputFiles(path.join(dir, 'backup.json'));
    await page.getByRole('button', { name: /Confirm & Overwrite|^Restore$/ }).click();
    await settle(1500);
    await check('restore the backup');

    // Then the trades, from a CSV like the broker's.
    if (await page.locator('.settings-sheet').count()) await closeSettings();
    await page.locator('input[type=file][accept=".csv"]').first().setInputFiles(path.join(dir, 'transactions.csv'));
    await settle(2500);
    await check('upload the transactions CSV');
    assert.ok(await page.getByText('Upload a CSV to begin').count() === 0, 'the trades did not load');

    // Markets is not a tab: it opens full screen from Market Movers on Investments, and Back returns.
    assert.equal(await page.getByRole('tab', { name: 'Markets' }).count(), 0, 'Markets should no longer be a tab');
    await page.getByRole('button', { name: /^Market Movers/ }).click();
    await settle(1500); await check('Markets from Market Movers');
    assert.ok(await page.locator('[data-tab-screen="markets"]').count() === 1, 'Market Movers should open the Markets screen');
    await page.getByRole('button', { name: 'Back' }).first().click();
    await settle();
    assert.ok(await page.locator('[data-tab-screen="markets"]').count() === 0, 'Back should close the Markets screen');

    for (const name of ['Investments', 'Estate', 'Cash Flow']) await tab(name);

    // Estate's chart: the six ranges share one row with Total / Liquid / C&C on an iPhone 17, and YTD draws.
    await tab('Estate');
    const estate = page.locator('[data-tab-screen="estate"]');
    const ytd = estate.getByRole('button', { name: 'YTD', exact: true });
    const [ytdBox, totalBox] = [await ytd.boundingBox(), await estate.getByRole('button', { name: 'Total', exact: true }).boundingBox()];
    assert.ok(Math.abs(ytdBox.y - totalBox.y) < 2, 'the Estate ranges should sit on one row with Total / Liquid / C&C');
    await ytd.click();
    await settle(); await check('Estate YTD');

    // Estate's Assets card: opened, its rows (your share of the house and mortgage) add up to the card's vs 1m change.
    const assets = page.getByRole('button', { name: /^Assets/ });
    await assets.scrollIntoViewIfNeeded();
    await assets.click();
    await settle();
    const money = t => { const m = t.match(/([+\u2212])£([\d,]+)/); return m ? (m[1] === '+' ? 1 : -1) * +m[2].replace(/,/g, '') : 0; };
    const card = assets.locator('xpath=..');
    const head = money(await assets.innerText());
    // Each row: name, tag, change, value. The change is the line before the value.
    const rows = await card.locator(':scope > div').last().locator(':scope > div').allInnerTexts();
    const changes = rows.map(t => t.split('\n').filter(Boolean)).filter(l => l.length >= 3).map(l => money(l[l.length - 2]));
    assert.ok(changes.length >= 2, 'the Assets card should list the house and mortgage');
    const rowSum = changes.reduce((x, y) => x + y, 0);
    assert.ok(Math.abs(head - rowSum) <= 2, `Assets rows should add up to the vs 1m change (${rowSum} vs ${head})`);
    await tab('Cash Flow');

    // Cash Flow's C&C avg switch: C&C's drift from Estate, with what left it outside the bills.
    await page.getByRole('switch', { name: 'C&C avg' }).click();
    await settle(); await check('Cash Flow Actual');
    assert.ok((await page.locator('body').innerText()).includes('Not in bills'), 'Actual should show what left C&C outside the bills');
    assert.ok(await page.getByRole('button', { name: '+ Bonus', exact: true }).count() === 1, 'Actual keeps the Salary / + Bonus switch');
    await page.getByRole('switch', { name: 'C&C avg' }).click();
    await settle();

    // Cash Flow's own pages: Pay and the bills.
    for (const label of ['Pay', 'Bills']) {
        await page.getByRole('button', { name: new RegExp('^' + label + '\\b') }).first().click();
        await settle(1000); await check('Cash Flow page ' + label);
        // Pay values the year's share vests at today's price: the Acme share plan supplies it.
        if (label === 'Pay') assert.ok((await page.locator('body').innerText()).includes('today\u2019s price'), 'the vest should use the share plan\'s price');
        await page.getByRole('button', { name: /Back/ }).first().click();
        await settle();
    }

    // Investments: the account's holdings sheet.
    await tab('Investments');
    assert.ok((await page.locator('body').innerText()).includes('SPXT'), 'the chart should name its benchmark SPXT');
    // The chart's All | Sub toggle: All puts the excluded holdings (gilts, funds) in, and Sub goes back.
    await page.locator('[data-chart-scope] button', { hasText: 'All' }).click();
    await settle(1200); await check('chart All');
    await page.locator('[data-chart-scope] button', { hasText: 'Sub' }).click();
    await settle(); await check('chart Sub');

    // The £ chart's move (top right) is the table's range, also after the press ends: From start, then Custom. Each press
    // ends with the mouse off the chart, as a lifted finger would be (a mouse still over the chart keeps scrubbing).
    await page.getByRole('button', { name: '£', exact: true }).click();
    await settle();
    await page.getByRole('button', { name: 'Analyse' }).click();
    await settle();
    const chart = await page.locator('.chart-noselect').boundingBox();
    const press = async fx => { await page.mouse.move(chart.x + chart.width * fx, chart.y + chart.height / 2); await page.mouse.down(); await page.mouse.up(); await page.mouse.move(chart.x + chart.width / 2, chart.y - 40); await settle(400); };
    // The table's header is the gain; plus its Net money in row (when shown) it is the line's move, the chart's figure.
    const moves = async () => {
        const pounds = s => +((s.match(/[+−-]£[\d,]+/) || ['0'])[0].replace('−', '-').replace(/[£,]/g, ''));
        const flows = await page.locator('[data-flows]').count() ? pounds(await page.locator('[data-flows]').innerText()) : 0;
        return [pounds(await page.locator('[data-chart-move]').innerText()), pounds(await page.locator('[data-range-total]').innerText()) + flows];
    };
    await press(0.3);
    await press(0.8);
    await check('£ chart, two days pressed');
    let [chip, table] = await moves();
    assert.ok(await page.locator('[data-range-total]').count() === 1, 'the £ table should show a total');
    assert.ok(Math.abs(chip - table) <= 1, 'From start: the chart\'s move ' + chip + ' should be the table\'s gain + money in ' + table);
    await page.getByRole('button', { name: 'Custom' }).click();
    await settle();
    [chip, table] = await moves();
    assert.ok(Math.abs(chip - table) <= 1, 'Custom: the chart\'s move ' + chip + ' should be the table\'s gain + money in ' + table + ' after the press ends');
    // P (peak to now) and T (trough to now) set the range from the line's highest / lowest day to the latest day; the
    // chart's move and the table must still agree, and the chip lights up.
    for (const [name, label] of [['Peak to now', 'P'], ['Trough to now', 'T']]) {
        const btn = page.getByRole('button', { name: name });
        if (await btn.isDisabled()) continue;
        await btn.click();
        await settle();
        await check('£ chart, ' + label);
        assert.equal(await btn.getAttribute('aria-pressed'), 'true', label + ' should light up once tapped');
        [chip, table] = await moves();
        assert.ok(Math.abs(chip - table) <= 1, label + ': the chart\'s move ' + chip + ' should be the table\'s gain + money in ' + table);
        if (label === 'P') assert.ok(chip <= 0, 'peak to now cannot be a rise: ' + chip);
        if (label === 'T') assert.ok(chip >= 0, 'trough to now cannot be a fall: ' + chip);
    }
    await page.getByRole('button', { name: 'Hide contributors' }).click();
    await page.getByRole('button', { name: '%', exact: true }).click();
    await settle();
    // % mode: P and T light up, and the four range chips stay on one line, clear of the Portfolio / S&P figures.
    await page.getByRole('button', { name: 'Analyse' }).click();
    await settle();
    for (const name of ['Peak to now', 'Trough to now']) {
        const btn = page.getByRole('button', { name: name });
        if (await btn.isDisabled()) continue;
        await btn.click();
        await settle();
        await check('% chart, ' + name);
        assert.equal(await btn.getAttribute('aria-pressed'), 'true', name + ' should light up once tapped');
    }
    const fs0 = await page.getByRole('button', { name: 'From start' }).boundingBox();
    const tBox = await page.getByRole('button', { name: 'Trough to now' }).boundingBox();
    const figBoxes = [await page.locator('[data-range-total]').boundingBox(), await page.getByText('Portfolio', { exact: true }).boundingBox()];
    const spx = page.getByText(/^SPXT £$/);
    if (await spx.count()) figBoxes.push(await spx.boundingBox());
    assert.ok(Math.abs(fs0.y - tBox.y) < 2 && fs0.height < 30, 'the range chips should sit on one line');
    for (const f of figBoxes) assert.ok(tBox.y >= f.y + f.height || tBox.x + tBox.width <= f.x, 'the range chips should not overlap the figures');
    await page.getByRole('button', { name: 'Hide contributors' }).click();
    await settle();
    await page.getByText('ISA', { exact: true }).first().click();
    await settle(1000); await check('holdings sheet');
    await page.getByRole('button', { name: 'Close' }).first().click();
    await settle();

    // Every Settings section, opened in turn.
    await openSettings();
    const sections = await page.locator('.settings-sheet button[aria-expanded]').count();
    assert.ok(sections >= 5, 'expected the Settings sections, found ' + sections);
    for (let i = 0; i < sections; i++) {
        const head = page.locator('.settings-sheet button[aria-expanded]').nth(i);
        const title = (await head.textContent()).trim();
        await head.click(); await settle(600); await check('Settings section ' + title);
    }
    await closeSettings();
    await check('close Settings');
});
