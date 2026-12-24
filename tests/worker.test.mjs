// The Cloudflare Worker (index.js): only the app's own site may use it, and only for the allowed hosts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import worker from '../index.js';

const APP = 'https://fwilson02.github.io';
const proxy = target => 'https://w.example/proxy?url=' + encodeURIComponent(target);
const YAHOO = proxy('https://query1.finance.yahoo.com/v8/finance/chart/VWRL.L');

globalThis.fetch = async () => new Response('{}', { headers: { 'Content-Type': 'application/json' } });

test('the app\'s site gets through, with CORS for that site', async () => {
    const r = await worker.fetch(new Request(YAHOO, { headers: { Origin: APP } }));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), APP);
    const pre = await worker.fetch(new Request(YAHOO, { method: 'OPTIONS', headers: { Origin: APP } }));
    assert.equal(pre.status, 204);
});

test('other sites and requests with no Origin are refused', async () => {
    assert.equal((await worker.fetch(new Request(YAHOO, { headers: { Origin: 'https://example.com' } }))).status, 403);
    assert.equal((await worker.fetch(new Request(YAHOO))).status, 403);
});

test('only the allowed hosts are proxied', async () => {
    const r = await worker.fetch(new Request(proxy('https://example.com/'), { headers: { Origin: APP } }));
    assert.equal(r.status, 403);
});

test('the app no longer carries its own copy of the Worker: index.js is the only one', () => {
    const html = fs.readdirSync(new URL('../docs/', import.meta.url)).filter(f => f.endsWith('.js'))
        .map(f => fs.readFileSync(new URL('../docs/' + f, import.meta.url), 'utf8')).join('\n');
    assert.equal(html.includes('CLOUDFLARE_WORKER_SOURCE'), false);
    assert.equal(html.includes('Copy Worker code'), false);
});

// ── Backups ──
function memoryKV() {
    const m = new Map();
    return { map: m,
             get: async k => (m.has(k) ? m.get(k) : null),
             put: async (k, v) => { m.set(k, v); },
             delete: async k => { m.delete(k); },
             list: async ({ prefix }) => ({ keys: [...m.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true }) };
}
const ENC = JSON.stringify({ format: 'portfolio-cloud-backup', v: 1, data: 'c2NyYW1ibGVk' });
const call = (env, path, init = {}) => worker.fetch(new Request('https://w.example' + path,
    { ...init, headers: { Origin: APP, ...(init.headers || {}) } }), env);
const auth = { Authorization: 'Bearer s3cret' };

test('backup: 501 until the KV namespace and token are set up', async () => {
    assert.equal((await call({}, '/backup', { headers: auth })).status, 501);
    assert.equal((await call(undefined, '/backup', { headers: auth })).status, 501);
});

test('backup: the token is required', async () => {
    const env = { BACKUPS: memoryKV(), BACKUP_TOKEN: 's3cret' };
    assert.equal((await call(env, '/backup')).status, 401);
    assert.equal((await call(env, '/backup', { headers: { Authorization: 'Bearer s3cre' } })).status, 401);
    assert.equal((await call(env, '/backup', { method: 'PUT', body: ENC, headers: { Authorization: 'Bearer nope' } })).status, 401);
    assert.equal(env.BACKUPS.map.size, 0);
});

test('backup: store, read back, list days; only encrypted backups are accepted', async () => {
    const env = { BACKUPS: memoryKV(), BACKUP_TOKEN: 's3cret' };
    assert.equal((await call(env, '/backup', { headers: auth })).status, 404);
    assert.equal((await call(env, '/backup', { method: 'PUT', body: '{"plain":true}', headers: auth })).status, 400);
    const put = await call(env, '/backup', { method: 'PUT', body: ENC, headers: auth });
    assert.equal(put.status, 200);
    const { day } = await put.json();
    assert.equal(await (await call(env, '/backup', { headers: auth })).text(), ENC);
    assert.equal(await (await call(env, '/backup?day=' + day, { headers: auth })).text(), ENC);
    assert.deepEqual((await (await call(env, '/backup/list', { headers: auth })).json()).days, [day]);
});

test('backup: preflight allows PUT with the token header', async () => {
    const r = await call({}, '/backup', { method: 'OPTIONS' });
    assert.equal(r.status, 204);
    assert.match(r.headers.get('access-control-allow-methods'), /PUT/);
    assert.match(r.headers.get('access-control-allow-headers'), /Authorization/);
});

// ── Backup rate limit (token guessing) ──
function limiter(limit) {
    const counts = new Map(), keys = [];
    return { keys, limit: async ({ key }) => { keys.push(key); const n = (counts.get(key) || 0) + 1; counts.set(key, n); return { success: n <= limit }; } };
}
const fromIp = ip => ({ ...auth, 'CF-Connecting-IP': ip });

test('backup: each IP gets a limited number of calls a minute, right token or wrong', async () => {
    const env = { BACKUPS: memoryKV(), BACKUP_TOKEN: 's3cret', BACKUP_LIMITER: limiter(3) };
    const wrong = { Authorization: 'Bearer guess', 'CF-Connecting-IP': '203.0.113.9' };
    for (let i = 0; i < 3; i++) assert.equal((await call(env, '/backup', { headers: wrong })).status, 401);
    const r = await call(env, '/backup', { headers: wrong });
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('retry-after'), '60');
    assert.equal(r.headers.get('access-control-allow-origin'), APP, 'the app can read the 429');
    // Over the limit even the right token waits, so a 429 says nothing about whether a guess was right.
    assert.equal((await call(env, '/backup', { headers: { ...auth, 'CF-Connecting-IP': '203.0.113.9' } })).status, 429);
    // Another caller is counted separately.
    assert.equal((await call(env, '/backup', { headers: fromIp('198.51.100.7') })).status, 404);
    assert.ok(env.BACKUP_LIMITER.keys.every(k => k.startsWith('backup:')));
});

test('backup: the proxy is not rate limited, and no limiter or a failing one lets backups through', async () => {
    const env = { BACKUPS: memoryKV(), BACKUP_TOKEN: 's3cret', BACKUP_LIMITER: limiter(0) };
    assert.equal((await worker.fetch(new Request(YAHOO, { headers: { Origin: APP } }), env)).status, 200);
    assert.equal(env.BACKUP_LIMITER.keys.length, 0);
    assert.equal((await call({ BACKUPS: memoryKV(), BACKUP_TOKEN: 's3cret' }, '/backup', { headers: auth })).status, 404);
    const broken = { BACKUPS: memoryKV(), BACKUP_TOKEN: 's3cret', BACKUP_LIMITER: { limit: async () => { throw new Error('down'); } } };
    assert.equal((await call(broken, '/backup', { headers: auth })).status, 404);
});

test('backup: wrangler.json binds BACKUP_LIMITER with the limit index.js documents', () => {
    const cfg = JSON.parse(fs.readFileSync(new URL('../wrangler.json', import.meta.url), 'utf8'));
    const rl = (cfg.ratelimits || []).find(r => r.name === 'BACKUP_LIMITER');
    assert.ok(rl, 'ratelimits BACKUP_LIMITER missing from wrangler.json');
    assert.equal(rl.simple.period, 60);
    const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.equal(rl.simple.limit, +(src.match(/const BACKUP_LIMIT = (\d+);/) || [])[1]);
    // The top-level ratelimits field needs Wrangler 4.36 or later (Workers Builds deploys with package.json's version).
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const [maj, min] = pkg.devDependencies.wrangler.replace(/^[^\d]*/, '').split('.').map(Number);
    assert.ok(maj > 4 || (maj === 4 && min >= 36), 'wrangler must be ^4.36.0 or later in package.json');
});

test('the removed widget endpoint is gone, and a backup clears the record it left', async () => {
    const env = { BACKUPS: memoryKV(), BACKUP_TOKEN: 's3cret' };
    await env.BACKUPS.put('move:snapshot', '{"v":1}');
    assert.equal((await worker.fetch(new Request('https://w.example/move'), env)).status, 403);
    assert.equal((await call(env, '/move', { method: 'PUT', body: '{}', headers: { Authorization: 'Bearer s3cret' } })).status, 405);
    const enc = JSON.stringify({ format: 'portfolio-cloud-backup', data: 'abc' });
    assert.equal((await call(env, '/backup', { method: 'PUT', body: enc, headers: { Authorization: 'Bearer s3cret' } })).status, 200);
    assert.equal(await env.BACKUPS.get('move:snapshot'), null);
    assert.equal(await env.BACKUPS.get('latest'), enc, 'the backup itself is stored as before');
});
