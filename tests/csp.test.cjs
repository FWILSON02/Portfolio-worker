// The Content Security Policy in docs/index.html (see tools/csp.cjs): it must be up to date with the page's inline
// scripts and CDN files, or the browser refuses to run them and the app shows a blank screen.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { expectedCsp, cdnScripts, CONNECT, META } = require('../tools/csp.cjs');

const DOCS = path.join(__dirname, '..', 'docs');
const html = fs.readFileSync(path.join(DOCS, 'index.html'), 'utf8');
const csp = (html.match(META) || [])[1];

test('index.html has a CSP <meta> before any script', () => {
    assert.ok(csp, 'no CSP <meta> in docs/index.html');
    assert.ok(html.indexOf('http-equiv="Content-Security-Policy"') < html.indexOf('<script'), 'the CSP <meta> must come before the first <script>');
});

test('the CSP matches the page (run node tools/csp.cjs after editing an inline script)', () => {
    assert.equal(csp, expectedCsp(html), 'stale CSP: run `node tools/csp.cjs` and commit docs/index.html');
});

test('every script is an external file or a plain inline block the CSP can hash', () => {
    const body = html.replace(/<!--[\s\S]*?-->/g, '');
    for (const m of body.matchAll(/<script\b([^>]*)>/g)) {
        const attrs = m[1].trim();
        assert.ok(attrs === '' || /\bsrc="/.test(attrs), 'inline script with attributes (not hashable as written): <script ' + attrs + '>');
    }
    assert.equal(/\son[a-z]+="/i.test(body), false, 'inline event handler attribute (onclick= etc.) would be blocked by the CSP');
    assert.equal(cdnScripts(html).length, 4, 'expected the four pinned CDN scripts');
});

test('the CSP blocks what it is meant to', () => {
    assert.match(csp, /(^|; )default-src 'none'(;|$)/);
    assert.match(csp, /(^|; )base-uri 'none'(;|$)/);
    assert.match(csp, /(^|; )form-action 'none'(;|$)/);
    const scriptSrc = csp.split('; ').find(d => d.startsWith('script-src '));
    assert.equal(/'unsafe-inline'|'unsafe-eval'|\s\*|https:(\s|$)/.test(scriptSrc), false, 'script-src must not be loosened');
    const connect = csp.split('; ').find(d => d.startsWith('connect-src '));
    assert.equal(/\s\*|https:(\s|$)|\*\./.test(connect), false, 'connect-src must list exact hosts, no wildcards');
});

test('the default Worker URL in sync.js is allowed by connect-src', () => {
    const sync = fs.readFileSync(path.join(DOCS, 'sync.js'), 'utf8');
    const worker = (sync.match(/const WORKER_URL = '([^']+)'/) || [])[1];
    assert.ok(worker, 'WORKER_URL not found in sync.js');
    assert.ok(CONNECT.includes(new URL(worker).origin), 'add ' + new URL(worker).origin + ' to CONNECT in tools/csp.cjs');
});

// Price APIs are reached through the Worker (proxyFetch), so the CSP need not list them. A direct fetch of a new host
// would be blocked: this lists every https host the app scripts fetch directly (via _fetchBuffered, not proxyFetch).
test('every API host fetched directly (not through the Worker) is in connect-src', () => {
    const src = fs.readdirSync(DOCS).filter(f => f.endsWith('.js') && f !== 'sw.js')
        .map(f => fs.readFileSync(path.join(DOCS, f), 'utf8')).join('\n');
    const direct = [...src.matchAll(/const url\s*=\s*['`](https:\/\/[^/'`]+)[^;]*;\s*\n\s*const res\s*=\s*await _fetchBuffered\(/g)];
    assert.ok(direct.length >= 1, 'expected the Alpha Vantage direct fetch to be found');
    for (const m of direct)
        assert.ok(CONNECT.includes(m[1]), m[1] + ' is fetched directly: add it to CONNECT in tools/csp.cjs');
});
