// The app's Content Security Policy (the <meta http-equiv="Content-Security-Policy"> in docs/index.html).
// What it is for: if a script ever got into the page (a bad CDN file the SRI check missed, a future bug), it could not
// load more code or send the data anywhere but the Worker and Alpha Vantage.
//   • Scripts: this site, the four pinned CDN files (exact paths), and the inline <script> blocks by their sha256.
//     An inline block that changes (APP_BUILD does in every PR) needs its new hash: run `node tools/csp.cjs` after
//     editing index.html. tests/csp.test.cjs fails until you do.
//   • Network (fetch): this site, the Worker, and Alpha Vantage (the one price API called directly; the rest go through
//     the Worker). A new Worker address or a new direct API must be added to CONNECT below.
//   • Styles allow inline: the page has a <style> block and style attributes, and React sets styles. Style can't send data.
// GitHub Pages can't send headers, so this is a <meta>: frame-ancestors and reporting are not available that way.
//
//   node tools/csp.cjs           rewrites the <meta> in docs/index.html
//   require('./tools/csp.cjs')   { expectedCsp(html), CONNECT, CDN_SCRIPTS }
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const CONNECT = [
    'https://morning-tree-9d1b.fergushastiewilson.workers.dev',   // WORKER_URL in docs/sync.js
    'https://www.alphavantage.co',                               // providers.js daily-close cross-check (direct, not proxied)
];

// The pinned CDN scripts named in index.html.
function cdnScripts(html) {
    return [...html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<script[^>]*\ssrc="(https:\/\/cdn\.jsdelivr\.net\/[^"]+)"/g)].map(m => m[1]);
}
// sha256 of each inline <script> block's exact text, as the browser hashes it.
function inlineHashes(html) {
    return [...html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<script>([\s\S]*?)<\/script>/g)]
        .map(m => "'sha256-" + crypto.createHash('sha256').update(m[1], 'utf8').digest('base64') + "'");
}
function expectedCsp(html) {
    return [
        "default-src 'none'",
        ["script-src 'self'", ...cdnScripts(html), ...inlineHashes(html)].join(' '),
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        ["connect-src 'self'", ...CONNECT].join(' '),
        "worker-src 'self'",
        "manifest-src 'self'",
        "base-uri 'none'",
        "form-action 'none'",
    ].join('; ');
}
const META = /<meta http-equiv="Content-Security-Policy" content="([^"]*)" \/>/;

module.exports = { expectedCsp, cdnScripts, inlineHashes, CONNECT, META };

if (require.main === module) {
    const file = path.join(__dirname, '..', 'docs', 'index.html');
    const html = fs.readFileSync(file, 'utf8');
    if (!META.test(html)) { console.error('No CSP <meta> found in docs/index.html'); process.exit(1); }
    const next = html.replace(META, () => '<meta http-equiv="Content-Security-Policy" content="' + expectedCsp(html) + '" />');
    if (next === html) console.log('CSP already up to date.');
    else { fs.writeFileSync(file, next); console.log('CSP updated in docs/index.html.'); }
}
