// App lock (docs/lock.js) in headless Chromium with a virtual passkey that supports PRF (like iCloud Keychain):
// turn it on, check the data on disk is encrypted, unlock with Face ID and with the passphrase, and turn it off again.
// Served offline from this checkout like tests/smoke.test.mjs; skipped locally without Playwright and the CDN packages.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const DOCS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs');
const SITE = 'https://fwilson02.github.io/Portfolio-worker/';
let playwright = null;
try { playwright = require('playwright'); for (const p of ['react', 'react-dom', 'xlsx', 'papaparse']) require.resolve(p + '/package.json'); }
catch (e) { if (process.env.SMOKE_REQUIRED) throw e; playwright = null; }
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

// Every record of the app's four databases as stored on disk, and the localStorage secrets.
const RAW = () => (async () => {
    const out = {};
    for (const name of ['portfolio-pf', 'portfolio-balances', 'portfolio-pay', 'portfolio-lifeadmin']) {
        const db = await new Promise((res, rej) => { const r = indexedDB.open(name, 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
        const st = db.transaction('kv').objectStore('kv');
        const keys = await new Promise(res => { const r = st.getAllKeys(); r.onsuccess = () => res(r.result); });
        for (const k of keys) out[name + ':' + k] = await new Promise(res => { const r = db.transaction('kv').objectStore('kv').get(k); r.onsuccess = () => res(r.result); });
        db.close();
    }
    return { db: out, ls: { td: localStorage.getItem('twelvedata_api_key'), pass: localStorage.getItem('cloud_backup_passphrase'),
                            hints: localStorage.getItem('estate_login_hints'), vault: localStorage.getItem('app_vault_v1') } };
})();

test('app lock: on, encrypted on disk, Face ID and passphrase unlock, off', { skip: !playwright && 'Playwright not installed', timeout: 180000 }, async t => {
    const browser = await playwright.chromium.launch(process.env.SMOKE_CHROME_CHANNEL ? { channel: process.env.SMOKE_CHROME_CHANNEL } : {});
    t.after(() => browser.close());
    const ctx = await browser.newContext({ viewport: { width: 402, height: 874 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push('uncaught: ' + (e.stack || e.message)));
    page.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) errors.push('console.error: ' + m.text()); });
    await serve(page);
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal',
        hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true } });

    // Some data of every kind, written through the app's own storage functions, then a reload so the app reads it.
    await page.goto(SITE);
    await page.waitForFunction(() => typeof idbSet === 'function' && window.BalancesStore);
    await page.evaluate(async () => {
        await idbSet('lock_test', { at: new Date('2026-12-01T10:00:00Z'), n: NaN, inf: -Infinity });
        await idbSet('transactions', [{ tradeDate: '01/12/2026', ticker: 'VWRL', units: 10, value: 1000 }]);
        await window.BalancesStore.restore({ v: 1, accounts: [{ id: 'a1', name: 'Test Bank', group: 'Cash' }], snapshots: [], lastExportAt: null, updatedAt: null });
        setTdApiKey('td-secret-123'); setCloudBackupPass('backup pass phrase');
        localStorage.setItem('estate_login_hints', JSON.stringify({ testbank: 'the usual' }));
    });
    const before = await page.evaluate(RAW);
    assert.equal(before.ls.td, 'td-secret-123');
    assert.ok(before.db['portfolio-pf:transactions'] && !before.db['portfolio-pf:transactions'].$alSealed);

    // Turn on from Settings → Keys & connections → App lock (Face ID via the virtual passkey); the app reloads to the lock screen.
    const shot = async name => { if (process.env.APP_LOCK_SHOTS) await page.screenshot({ path: path.join(process.env.APP_LOCK_SHOTS, name + '.png') }); };
    await page.reload();
    await page.getByRole('button', { name: 'Settings' }).click();
    await page.getByRole('button', { name: /^Keys & connections/ }).click();
    await page.getByPlaceholder(/^Unlock passphrase/).fill('correct horse battery');
    await page.getByText('Turn On With Face ID').scrollIntoViewIfNeeded();
    await shot('settings-off');
    await page.getByText('Turn On With Face ID').click();
    await page.getByText('Lock on. Unlock with Face ID to finish.').waitFor();
    // The lock screen asks for Face ID as soon as it opens: the virtual passkey answers, so it unlocks with no tap.
    // Face ID is asked for as lock.js loads, so the lock can open before the later scripts have run: wait for the app itself
    // (its tab bar), not only the unlock, before calling those scripts' functions.
    await page.waitForFunction(() => appLockUnlocked() && document.querySelector('[role="tab"]') && !document.body.innerText.includes('Portfolio is locked'));
    await page.waitForFunction(() => window.BalancesStore && window.BalancesStore.get().accounts.length === 1);

    const sealed = await page.evaluate(RAW);
    for (const [k, v] of Object.entries(sealed.db)) assert.equal(v && v.$alSealed, 1, k + ' is encrypted on disk');
    assert.equal(sealed.ls.td, null); assert.equal(sealed.ls.pass, null); assert.equal(sealed.ls.hints, null);
    assert.ok(sealed.ls.vault && !sealed.ls.vault.includes('td-secret'), 'secrets are in the encrypted vault');
    const seen = await page.evaluate(async () => ({ td: getTdApiKey(), pass: getCloudBackupPass(), tx: await idbGet('transactions') }));
    assert.equal(seen.td, 'td-secret-123'); assert.equal(seen.pass, 'backup pass phrase');
    assert.equal(seen.tx[0].ticker, 'VWRL');
    assert.deepEqual(await page.evaluate(async () => { const v = await idbGet('lock_test'); return [v.at instanceof Date && v.at.toISOString(), Number.isNaN(v.n), v.inf]; }),
        ['2026-12-01T10:00:00.000Z', true, -Infinity], 'Dates, NaN and Infinity survive encryption');

    // A save while locked-on is stored encrypted, and a new secret goes into the vault.
    await page.evaluate(async () => { setAvApiKey('av-secret-9'); await idbSet('prices', { VWRL: [{ date: '2026-12-01', close: 100 }] }); });
    await page.waitForFunction(() => !localStorage.getItem('alphavantage_api_key'));
    assert.equal((await page.evaluate(RAW)).db['portfolio-pf:prices'].$alSealed, 1);

    // Passphrase: a wrong one is refused, the right one opens.
    // Leaving the app covers it at once; coming back soon lifts the cover, coming back after 5 minutes reloads to the lock.
    const setVisible = v => page.evaluate(v => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v });
                                                 document.dispatchEvent(new Event('visibilitychange')); }, v);
    await setVisible('hidden');
    assert.equal(await page.locator('#app-lock-cover').count(), 1, 'covered as soon as it is left');
    await setVisible('visible');
    assert.equal(await page.locator('#app-lock-cover').count(), 0, 'uncovered when back within 5 minutes');
    // The next page load's Face ID is cancelled, as if the user dismissed it.
    await page.addInitScript(() => {
        if (!sessionStorage.getItem('cancelFaceIdOnce')) return;
        sessionStorage.removeItem('cancelFaceIdOnce');
        navigator.credentials.get = () => Promise.reject(new DOMException('cancelled', 'NotAllowedError'));
    });
    await page.evaluate(() => sessionStorage.setItem('cancelFaceIdOnce', '1'));
    await setVisible('hidden');
    await page.evaluate(() => { const real = Date.now; Date.now = () => real() + 6 * 60 * 1000; });   // six minutes later
    await Promise.all([page.waitForEvent('load'), setVisible('visible')]);

    // Passphrase: Face ID was cancelled, so the button stays and the passphrase is used. A wrong one is refused.
    await page.getByText('Portfolio is locked').waitFor();
    await shot('lock-screen');
    await page.getByRole('button', { name: 'Use passphrase' }).click();
    await page.getByPlaceholder('Passphrase').fill('wrong passphrase here');
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await page.getByText('Wrong passphrase.').waitFor();
    await page.getByPlaceholder('Passphrase').fill('correct horse battery');
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await page.waitForFunction(() => appLockUnlocked() && window.BalancesStore && window.BalancesStore.get().accounts.length === 1);
    assert.equal(await page.evaluate(() => getAvApiKey()), 'av-secret-9');
    await page.getByRole('button', { name: 'Settings' }).click();
    // Settings reopens the section it last showed, so open it only if it is closed.
    if (!await page.getByText('Lock Now').count()) await page.getByRole('button', { name: /^Keys & connections.*app lock on/ }).click();
    await page.getByText('Lock Now').scrollIntoViewIfNeeded();
    await shot('settings-on');

    // Turn off: one more unlock decrypts everything back and removes the lock.
    await page.evaluate(() => appLockTurnOff());
    await page.reload();   // the lock screen asks for Face ID at once, and that unlock decrypts everything
    await page.waitForFunction(() => !appLockRecord() && window.BalancesStore && window.BalancesStore.get().accounts.length === 1);
    const after = await page.evaluate(RAW);
    for (const [k, v] of Object.entries(after.db)) assert.ok(!(v && v.$alSealed), k + ' is plain again');
    assert.equal(after.ls.td, 'td-secret-123'); assert.equal(after.ls.vault, null);
    assert.equal(await page.evaluate(async () => (await idbGet('lock_test')).at instanceof Date), true);
    await page.reload();
    await page.waitForFunction(() => window.BalancesStore && window.BalancesStore.get().accounts.length === 1);
    assert.equal(await page.locator('text=Portfolio is locked').count(), 0);

    assert.deepEqual(errors, []);
});
