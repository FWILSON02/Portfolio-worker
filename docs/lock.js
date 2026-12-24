// App lock (Settings → Keys & connections → App lock): Face ID on open, and the data on this phone encrypted at rest.
//   • One random data key (AES-GCM 256) encrypts every IndexedDB record (Investments, Estate, Pay, Cash Flow) and the
//     secrets kept in localStorage (API keys, cloud backup token and passphrase, login hints, giltsyield snapshots).
//   • The data key is stored only wrapped (encrypted), twice: by a key from a passkey's PRF output (Face ID), and by a
//     key from the unlock passphrase (PBKDF2, 600k). Unlocking unwraps it into memory; nothing readable is on disk.
//   • Turning the lock on or off only writes the lock record and reloads: the data itself is encrypted (or decrypted)
//     on the next unlock, before the app starts, so nothing else is writing while it happens.
//   • Leaving the app for LOCK_AFTER_MS reloads it, which drops the key and every decrypted value from memory.
// With the lock off every function here passes values straight through, so the app behaves exactly as before.
const APP_LOCK_KEY = 'app_lock_v1';          // the lock record: { v, credId, prfSalt, wrapPrf, wrapPass, pending }
const APP_VAULT_KEY = 'app_vault_v1';        // the encrypted localStorage secrets
const APP_LOCK_ITERATIONS = 600000;
const APP_LOCK_MIN_PASS = 12;
const LOCK_AFTER_MS = 5 * 60 * 1000;
const APP_LOCK_DBS = ['portfolio-pf', 'portfolio-balances', 'portfolio-pay', 'portfolio-lifeadmin'];   // each has one store, 'kv'
// localStorage keys that hold secrets or personal data. Everything else there is prices, caches and view settings.
const APP_LOCK_SECRET_KEYS = ['estate_login_hints', 'cloud_backup_token', 'cloud_backup_passphrase', 'twelvedata_api_key',
    'alphavantage_api_key', 'marketstack_api_key', 'giltsyield_api_key', 'giltsyield_snapshots_v1',
    'move_snapshot_sent_v1'];   // the removed widget's last snapshot: kept here so app.js can clear it from the vault
const _alHkdfInfo = new TextEncoder().encode('portfolio-app-lock-v1');

let _alKey = null;          // the data key while unlocked (a non-extractable CryptoKey)
let _alVault = null;        // the decrypted secrets while unlocked: { key: string }
let _alVaultWrite = Promise.resolve();

const _alB64 = buf => { let s = ''; const b = new Uint8Array(buf); for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s); };
const _alUnB64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const _alRandom = n => crypto.getRandomValues(new Uint8Array(n));

function appLockRecord() { try { const r = JSON.parse(localStorage.getItem(APP_LOCK_KEY) || 'null'); return r && r.v === 1 ? r : null; } catch { return null; } }
function appLockOn() { const r = appLockRecord(); return !!r && r.pending !== 'off'; }
function appLockUnlocked() { return !!_alKey; }

// JSON that keeps Dates, NaN and ±Infinity, which IndexedDB stored as they were before the lock.
function _alEncode(value) {
    return JSON.stringify(value, function (k, v) {
        const raw = this[k];
        if (raw instanceof Date) return { $alDate: raw.getTime() };
        if (typeof v === 'number' && !isFinite(v)) return { $alNum: String(v) };
        return v;
    });
}
function _alDecode(text) {
    return JSON.parse(text, (k, v) => {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
            const keys = Object.keys(v);
            if (keys.length === 1 && keys[0] === '$alDate') return new Date(v.$alDate);
            if (keys.length === 1 && keys[0] === '$alNum') return Number(v.$alNum);
        }
        return v;
    });
}
const _alIsSealed = v => !!v && typeof v === 'object' && v.$alSealed === 1 && typeof v.iv === 'string' && typeof v.ct === 'string';

async function _alEncryptWith(key, bytes) {
    const iv = _alRandom(12);
    return { iv: _alB64(iv), ct: _alB64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes)) };
}
async function _alDecryptWith(key, box) {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: _alUnB64(box.iv) }, key, _alUnB64(box.ct)));
}

// Runs task after every earlier task queued under the same id, so saves land in the order they were made.
const _alQueues = {};
function vaultQueue(id, task) {
    const run = (_alQueues[id] || Promise.resolve()).catch(() => {}).then(task);
    _alQueues[id] = run;
    return run;
}
// Waits for every queued task whose id starts with prefix (before clearing a whole database).
function vaultQueuesSettled(prefix) {
    return Promise.all(Object.keys(_alQueues).filter(id => id.startsWith(prefix)).map(id => _alQueues[id].catch(() => {})));
}

// Resolves once the data can be read: at once with the lock off, else when it's unlocked. Estate, Pay and Cash Flow
// start reading as their scripts load, before the lock screen has been passed, so their reads simply wait for this.
let _alReadyResolve;
const _alReady = new Promise(resolve => { _alReadyResolve = resolve; });
if (!appLockRecord()) _alReadyResolve();

async function _alSealNow(value) {
    if (!_alKey) throw new Error('App is locked');
    return Object.assign({ $alSealed: 1 }, await _alEncryptWith(_alKey, new TextEncoder().encode(_alEncode(value))));
}
async function _alOpenNow(stored) {
    if (!_alIsSealed(stored)) return stored;
    if (!_alKey) throw new Error('App is locked');
    return _alDecode(new TextDecoder().decode(await _alDecryptWith(_alKey, stored)));
}
// A value on its way into storage: sealed while the lock is on, unchanged while it is off.
async function vaultSeal(value) {
    if (value === undefined || !appLockOn()) return value;
    await _alReady;
    return _alSealNow(value);
}
// A value read from storage: opened if sealed, unchanged if not (data written before the lock was turned on).
async function vaultOpen(stored) {
    if (!_alIsSealed(stored)) return stored;
    await _alReady;
    return _alOpenNow(stored);
}

// Storage-like access to APP_LOCK_SECRET_KEYS: the decrypted vault while locked-on, localStorage while off.
const secureStore = {
    getItem(k) {
        if (_alVault) return Object.prototype.hasOwnProperty.call(_alVault, k) ? _alVault[k] : null;
        return localStorage.getItem(k);
    },
    setItem(k, v) {
        if (_alVault) { _alVault[k] = String(v); _alSaveVault(); return; }
        localStorage.setItem(k, v);
    },
    removeItem(k) {
        if (_alVault) { delete _alVault[k]; _alSaveVault(); return; }
        localStorage.removeItem(k);
    },
};
function _alSaveVault() {
    const snapshot = Object.assign({}, _alVault);
    _alVaultWrite = _alVaultWrite.then(() => _alSealNow(snapshot)).then(s => localStorage.setItem(APP_VAULT_KEY, JSON.stringify(s)))
        .catch(e => { if (typeof appLog === 'function') appLog('error', 'App lock: saving secrets failed: ' + (e && e.message || e)); });
    return _alVaultWrite;
}

// ── Keys ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
async function _alPassKey(pass, salt, iterations) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function _alPrfKey(prfOutput) {
    const base = await crypto.subtle.importKey('raw', prfOutput, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: _alHkdfInfo }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
const _alImportDataKey = raw => crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);

// Face ID: asks the passkey for its PRF output for this lock's salt. Null when the phone can't give one.
async function _alPrfGet(rec) {
    if (!window.PublicKeyCredential || !navigator.credentials) return null;
    const cred = await navigator.credentials.get({ publicKey: {
        challenge: _alRandom(32), rpId: location.hostname, userVerification: 'required', timeout: 60000,
        allowCredentials: [{ type: 'public-key', id: _alUnB64(rec.credId) }],
        extensions: { prf: { eval: { first: _alUnB64(rec.prfSalt) } } } } });
    const prf = cred && cred.getClientExtensionResults && cred.getClientExtensionResults().prf;
    return prf && prf.results && prf.results.first ? new Uint8Array(prf.results.first) : null;
}

// ── Unlock ───────────────────────────────────────────────────────────────────────────────────────────────────────────
async function _alUseDataKey(raw, rec) {
    _alKey = await _alImportDataKey(raw);
    raw.fill(0);
    await _alFinishPending(rec);
    _alReadyResolve();
}
async function appUnlockWithFaceId() {
    const rec = appLockRecord();
    if (!rec || !rec.wrapPrf) throw new Error('Face ID isn’t set up for the lock: use the passphrase.');
    const prf = await _alPrfGet(rec);
    if (!prf) throw new Error('This phone didn’t return the Face ID key: use the passphrase.');
    let raw;
    try { raw = await _alDecryptWith(await _alPrfKey(prf), rec.wrapPrf); }
    catch { throw new Error('That passkey doesn’t open this app’s data: use the passphrase.'); }
    await _alUseDataKey(raw, rec);
}
async function appUnlockWithPassphrase(pass) {
    const rec = appLockRecord();
    if (!rec) throw new Error('The app lock isn’t set up.');
    let raw;
    try { raw = await _alDecryptWith(await _alPassKey(pass, _alUnB64(rec.wrapPass.salt), rec.wrapPass.iterations), rec.wrapPass); }
    catch { throw new Error('Wrong passphrase.'); }
    await _alUseDataKey(raw, rec);
}

// Runs once the key is in memory and before the app starts: loads the secrets, and finishes a turn-on (encrypt what
// is still plain) or a turn-off (decrypt everything, then drop the lock). Both are safe to repeat if interrupted.
async function _alFinishPending(rec) {
    if (rec.pending === 'off') {
        await _alRewriteDbs(_alOpenNow);
        const stored = JSON.parse(localStorage.getItem(APP_VAULT_KEY) || 'null');
        const secrets = stored ? (await _alOpenNow(stored)) || {} : {};
        for (const k of Object.keys(secrets)) localStorage.setItem(k, secrets[k]);
        localStorage.removeItem(APP_VAULT_KEY);
        localStorage.removeItem(APP_LOCK_KEY);
        // The key stays in memory: a read that started before the unlock may still hold a sealed copy to open.
        return;
    }
    const stored = JSON.parse(localStorage.getItem(APP_VAULT_KEY) || 'null');
    _alVault = stored ? (await _alOpenNow(stored)) || {} : {};
    if (rec.pending === 'on') {
        // Secrets still in plain localStorage move into the vault; the vault is saved before they are removed.
        let moved = false;
        for (const k of APP_LOCK_SECRET_KEYS) {
            const v = localStorage.getItem(k);
            if (v != null) { _alVault[k] = v; moved = true; }
        }
        if (moved) await _alSaveVault();
        for (const k of APP_LOCK_SECRET_KEYS) localStorage.removeItem(k);
        await _alRewriteDbs(v => v === undefined || _alIsSealed(v) ? v : _alSealNow(v));
        delete rec.pending;
        localStorage.setItem(APP_LOCK_KEY, JSON.stringify(rec));
    }
}

// Every record of the four databases, rewritten through fn. A database that doesn't exist yet is created with its
// 'kv' store, exactly as its own module would create it, so a later open by that module finds it.
function _alOpenDb(name) {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(name, 1);
        req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv'); };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}
const _alReq = r => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
async function _alRewriteDbs(fn) {
    if (typeof indexedDB === 'undefined') return;
    for (const name of APP_LOCK_DBS) {
        const db = await _alOpenDb(name);
        try {
            const keys = await _alReq(db.transaction('kv', 'readonly').objectStore('kv').getAllKeys());
            for (const k of keys) {
                const before = await _alReq(db.transaction('kv', 'readonly').objectStore('kv').get(k));
                const after = await fn(before);
                if (after !== before) await new Promise((resolve, reject) => {
                    const tx = db.transaction('kv', 'readwrite');
                    tx.objectStore('kv').put(after, k);
                    tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
                });
            }
        } finally { db.close(); }
    }
}

// ── Turning it on and off (Settings) ─────────────────────────────────────────────────────────────────────────────────
// Whether this phone can make a passkey at all. Whether it gives a PRF key only shows when one is made.
async function appLockFaceIdAvailable() {
    try { return !!(window.PublicKeyCredential && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()); }
    catch { return false; }
}
// Makes the passkey (Face ID prompt), wraps a new data key with it and with the passphrase, and saves the lock record
// as pending 'on'. The caller reloads; the data is encrypted at the next unlock. Returns:
//   { faceId: true }                   saved, with Face ID.
//   { faceId: false, confirm, skip }   the passkey was made but the PRF key needs one more Face ID, which Safari may
//                                       only allow from a fresh tap: confirm() asks for it and saves; skip() saves
//                                       with the passphrase only. Nothing is saved until one of them is called.
//   { faceId: false }                  saved with the passphrase only (no Face ID asked for, or the phone gives no PRF key).
async function appLockTurnOn(pass, useFaceId) {
    if (appLockRecord()) throw new Error('The app lock is already on.');
    if (String(pass || '').length < APP_LOCK_MIN_PASS) throw new Error('Use at least ' + APP_LOCK_MIN_PASS + ' characters.');
    const raw = _alRandom(32), passSalt = _alRandom(16);
    const rec = { v: 1, pending: 'on', at: Date.now(),
        wrapPass: Object.assign({ salt: _alB64(passSalt), iterations: APP_LOCK_ITERATIONS }, await _alEncryptWith(await _alPassKey(pass, passSalt, APP_LOCK_ITERATIONS), raw)) };
    const save = async prf => {
        if (prf) rec.wrapPrf = await _alEncryptWith(await _alPrfKey(prf), raw);
        else { delete rec.credId; delete rec.prfSalt; }
        raw.fill(0);
        localStorage.setItem(APP_LOCK_KEY, JSON.stringify(rec));
        return { faceId: !!prf };
    };
    if (!useFaceId) return save(null);
    const prfSalt = _alRandom(32);
    const cred = await navigator.credentials.create({ publicKey: {
        rp: { name: 'Portfolio', id: location.hostname },
        user: { id: _alRandom(16), name: 'Portfolio app lock', displayName: 'Portfolio app lock' },
        challenge: _alRandom(32), timeout: 60000,
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'required' },
        extensions: { prf: { eval: { first: prfSalt } } } } });
    rec.credId = _alB64(cred.rawId); rec.prfSalt = _alB64(prfSalt);
    const ext = cred.getClientExtensionResults ? cred.getClientExtensionResults().prf : null;
    // Some phones return the PRF key when the passkey is made; others only say it's possible and need one Face ID more.
    if (ext && ext.results && ext.results.first) return save(new Uint8Array(ext.results.first));
    if (!ext || ext.enabled === false) return save(null);
    const prf = await _alPrfGet(rec).catch(() => null);
    if (prf) return save(prf);
    return { faceId: false,
             confirm: async () => { const p = await _alPrfGet(rec); if (!p) throw new Error('This phone didn’t return the Face ID key.'); return save(p); },
             skip: () => save(null) };
}
// Marks the lock to come off. The data is decrypted at the next unlock (which needs Face ID or the passphrase once more).
function appLockTurnOff() {
    const rec = appLockRecord();
    if (!rec) return;
    if (rec.pending === 'on') { localStorage.removeItem(APP_LOCK_KEY); return; }   // nothing was encrypted yet
    rec.pending = 'off';
    localStorage.setItem(APP_LOCK_KEY, JSON.stringify(rec));
}

// Leaving the app covers it at once, so neither the app switcher's picture nor the moment of coming back shows any
// figures. Coming back within LOCK_AFTER_MS lifts the cover; later, the cover stays while the page reloads to the lock
// screen, which drops the key and every decrypted value.
function _alCover(show) {
    let el = document.getElementById('app-lock-cover');
    if (!show) { if (el) el.remove(); return; }
    if (el) return;
    el = document.createElement('div');
    el.id = 'app-lock-cover';
    el.setAttribute('aria-hidden', 'true');
    el.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#09090b;display:flex;align-items:center;justify-content:center';
    const img = document.createElement('img');
    img.src = 'app-icon.png'; img.alt = '';
    img.style.cssText = 'width:72px;height:72px;border-radius:16px';
    el.appendChild(img);
    document.body.appendChild(el);
}
(function () {
    if (typeof document === 'undefined' || !document.addEventListener) return;
    let hiddenAt = null;
    const away = () => { if (!_alKey || !appLockOn()) return; if (hiddenAt == null) hiddenAt = Date.now(); _alCover(true); };
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') { away(); return; }
        if (hiddenAt != null && Date.now() - hiddenAt >= LOCK_AFTER_MS) { location.reload(); return; }
        hiddenAt = null;
        _alCover(false);
    });
    window.addEventListener('pagehide', away);
})();

// ── The lock screen ──────────────────────────────────────────────────────────────────────────────────────────────────
// Shown in place of the app until it's unlocked; onUnlock starts the app. A pending turn-off says what will happen.
function AppLockScreen({ onUnlock }) {
    const rec = appLockRecord() || {};
    const hasFace = !!rec.wrapPrf;
    const [mode, setMode] = React.useState(hasFace ? 'face' : 'pass');
    const [pass, setPass] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [err, setErr] = React.useState(null);
    const run = fn => {
        if (busy) return;
        setBusy(true); setErr(null);
        fn().then(onUnlock).catch(e => {
            setBusy(false);
            // Cancelling Face ID throws NotAllowedError: no message for that, the button is still there.
            if (e && e.name === 'NotAllowedError') return;
            setErr(e && e.message || String(e));
            if (mode === 'face') setMode('pass');
        });
    };
    // Face ID was asked for as lock.js loaded (_alEarly), before the rest of the app; the lock screen waits on that answer.
    // Without one (or after it), the button asks again. If the phone wants a tap first, the request fails quietly.
    React.useEffect(() => {
        const early = _alEarly;
        _alEarly = null;
        if (early) run(() => early); else if (hasFace) run(appUnlockWithFaceId);
    }, []);
    const font = '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif';
    const btn = (label, onClick, primary) => React.createElement('button', { type: onClick ? 'button' : 'submit', onClick: onClick || undefined, disabled: busy, style: {
        width: '100%', padding: '14px 16px', borderRadius: 12, border: primary ? 'none' : '1px solid #27272a', marginTop: 10,
        background: primary ? '#3b82f6' : 'transparent', color: primary ? '#fff' : '#60a5fa', fontFamily: font, fontSize: 16, fontWeight: 600,
        opacity: busy ? 0.6 : 1, WebkitTapHighlightColor: 'transparent' } }, label);
    return React.createElement('div', { style: { position: 'fixed', inset: 0, background: '#09090b', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 } },
        React.createElement('form', { onSubmit: e => { e.preventDefault(); if (mode === 'pass') run(() => appUnlockWithPassphrase(pass)); },
            style: { width: '100%', maxWidth: 340, textAlign: 'center' } },
            React.createElement('img', { src: 'app-icon.png', alt: '', style: { display: 'block', margin: '0 auto', width: 72, height: 72, borderRadius: 16 } }),
            React.createElement('div', { style: { fontFamily: font, fontSize: 20, fontWeight: 600, color: '#f4f4f5', marginTop: 16 } }, 'Portfolio is locked'),
            rec.pending === 'off' && React.createElement('div', { style: { fontFamily: font, fontSize: 13, color: '#a1a1aa', marginTop: 6 } }, 'Unlock once more to turn the lock off.'),
            mode === 'face'
                ? btn(busy ? 'Unlocking…' : 'Unlock with Face ID', () => run(appUnlockWithFaceId), true)
                : React.createElement(React.Fragment, null,
                    // A username field lets iPhone Passwords fill (and offer to save) the passphrase with Face ID.
                    React.createElement('input', { type: 'text', name: 'username', autoComplete: 'username', value: 'Portfolio app lock', readOnly: true, 'aria-hidden': true, tabIndex: -1,
                        style: { position: 'absolute', opacity: 0, height: 0, width: 0, pointerEvents: 'none' } }),
                    React.createElement('input', { type: 'password', name: 'password', autoComplete: 'current-password', value: pass, placeholder: 'Passphrase', autoFocus: !hasFace,
                        onChange: e => setPass(e.target.value),
                        style: { width: '100%', boxSizing: 'border-box', marginTop: 20, padding: '13px 14px', borderRadius: 12, background: '#0a0e14',
                                 border: '1px solid #27272a', color: '#f4f4f5', fontFamily: font, fontSize: 16 } }),
                    btn(busy ? 'Unlocking…' : 'Unlock', null, true)),
            err && React.createElement('div', { role: 'alert', style: { fontFamily: font, fontSize: 13, color: '#fbbf24', marginTop: 12, lineHeight: 1.4 } }, err),
            hasFace && !busy && React.createElement('button', { type: 'button', onClick: () => { setErr(null); setMode(mode === 'face' ? 'pass' : 'face'); },
                style: { background: 'none', border: 'none', color: '#71717a', fontFamily: font, fontSize: 13, marginTop: 18, WebkitTapHighlightColor: 'transparent' } },
                mode === 'face' ? 'Use passphrase' : 'Use Face ID')
        ));
}

// Ask for Face ID the moment this file runs: it loads first, so the prompt doesn't wait for React and the app's
// scripts to download and start. The lock screen picks up the answer; index.html skips it if already unlocked.
let _alEarly = null;
(function () {
    const rec = appLockRecord();
    if (!rec || !rec.wrapPrf || typeof document === 'undefined' || document.visibilityState === 'hidden') return;
    _alEarly = appUnlockWithFaceId();
    _alEarly.catch(() => {});
})();
