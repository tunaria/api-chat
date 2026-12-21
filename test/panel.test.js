// Checks on the panel page that need no editor: node test/run.js
// The page is text only, so these read it as text: the content policy and its nonces, no markup
// built from strings, every id and icon the script uses, and every message type it sends.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'media', 'chat.html'), 'utf8');
const ext = fs.readFileSync(path.join(root, 'extension.js'), 'utf8');
const cut = html.indexOf('<script');
const markup = html.slice(0, cut), script = html.slice(cut);

// the strict content policy is unchanged, and every style and script block carries the nonce
assert.ok(html.includes(`content="default-src 'none'; img-src {{CSP_SOURCE}} data:; style-src 'nonce-{{NONCE}}'; script-src 'nonce-{{NONCE}}';"`), 'content policy changed');
for (const tag of html.match(/<(style|script)\b[^>]*>/g)) assert.ok(tag.includes('nonce="{{NONCE}}"'), 'no nonce on ' + tag);

// nothing the policy would block, and nothing loaded from outside
assert.ok(!/\sstyle\s*=/.test(markup), 'inline style attribute');
assert.ok(!/\son[a-z]+\s*=/.test(markup), 'inline event handler');
assert.deepStrictEqual((html.match(/https?:\/\/[^'"\s)]+/g) || []).filter((u) => u !== 'http://www.w3.org/2000/svg'), [], 'outside address');

// text reaches the page as text only
for (const bad of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) assert.ok(!script.includes(bad), bad + ' in the panel script');

// every element the script looks up exists, once
const ids = new Set();
for (const m of markup.matchAll(/\sid="([^"]+)"/g)) { assert.ok(!ids.has(m[1]), 'id used twice: ' + m[1]); ids.add(m[1]); }
for (const m of script.matchAll(/\$\('([^']+)'\)/g)) assert.ok(ids.has(m[1]), 'script uses a missing element: ' + m[1]);
for (const m of script.matchAll(/for \(const id of \[([^\]]+)\]/g)) for (const q of m[1].matchAll(/'([^']+)'/g)) assert.ok(ids.has(q[1]), 'script uses a missing element: ' + q[1]);
for (const m of script.matchAll(/\[((?:'[A-Za-z]+',? ?)+)\]\.filter\(\(id\)/g)) for (const q of m[1].matchAll(/'([^']+)'/g)) assert.ok(ids.has(q[1]), 'script uses a missing element: ' + q[1]);

// every icon that is drawn has a symbol
for (const m of markup.matchAll(/href="#([^"]+)"/g)) assert.ok(ids.has(m[1]), 'missing icon: ' + m[1]);
for (const m of script.matchAll(/icon\('([^']+)'/g)) assert.ok(ids.has('i-' + m[1]), 'missing icon: i-' + m[1]);

// every message the panel sends is one the extension answers
const sent = new Set([...script.matchAll(/\{ type: '([A-Za-z]+)'/g)].map((m) => m[1]));
for (const t of ['ready', 'send', 'stop', 'answer', 'prefs', 'new', 'pick', 'delete', 'removeAllow', 'getContext', 'setContext', 'attach', 'detach', 'pickFiles', 'newestShot']) assert.ok(sent.has(t), 'panel no longer sends ' + t);
for (const t of sent) if (t !== 'sys') assert.ok(ext.includes(`m.type === '${t}'`) || ext.includes(`m.type !== '${t}'`), 'extension does not handle ' + t);

// every message the extension posts has a branch in the panel, or falls to the log
const handled = new Set([...script.matchAll(/m\.type === '([A-Za-z]+)'/g)].map((m) => m[1]));
for (const m of ext.matchAll(/post\(\{ type: '([A-Za-z]+)'/g)) assert.ok(handled.has(m[1]) || m[1] === 'sys', 'panel has no branch for ' + m[1]);

console.log('panel.test.js ok');
