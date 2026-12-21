// Run with: node test/attachments.test.js
// Attached files: the rules on their own, then the panel host with a stand-in editor and a
// stand-in CLI (no run is made and no key is used). It swaps loaded modules, so under
// test/run.js it runs in a process of its own. Its files stay in the system temp folder.
if (require.main !== module) {
  const r = require('child_process').spawnSync(process.execPath, [__filename], { encoding: 'utf8', timeout: 120000 });
  process.stdout.write(r.stdout || '');
  if (r.status !== 0) { process.stderr.write(r.stderr || ''); process.exit(1); }
  return;
}
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const Module = require('module');
const cp = require('child_process');
const { EventEmitter } = require('events');
const A = require('../attachments.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'api-chat-att-'));
const txt = Buffer.from('hello');

// what is accepted
for (const n of ['a.png', 'a.JPG', 'a.jpeg', 'a.gif', 'a.webp']) assert.strictEqual(A.check(n, 5, txt), 'image');
assert.strictEqual(A.check('a.pdf', 5, txt), 'pdf');
assert.strictEqual(A.check('a.bmp', 5, txt), 'bmp');
assert.strictEqual(A.check('session.txt', 5, txt), 'text');
assert.strictEqual(A.check('ps.log', 4, Buffer.from([0xff, 0xfe, 65, 0])), 'text', 'UTF-16 text');
assert.throws(() => A.check('a.exe', 5, Buffer.from([77, 90, 0])), /a\.exe is not a type/);
assert.throws(() => A.check('a.txt', 0, Buffer.alloc(0)), /a\.txt is empty/);
assert.throws(() => A.check('a.png', A.IMAGE_LIMIT + 1, txt), /a\.png is 10\.0 MB/);
assert.throws(() => A.check('a.log', A.FILE_LIMIT + 1, txt), /Use the paperclip/);
assert.strictEqual(A.check('a.log', 150 * 1048576, txt, true), 'text', 'a big log is fine in place');
assert.throws(() => A.inspect(tmp), /not a file/);
for (const c of ['\n', '\r', '\u0085', '\u2028', '\u2029']) assert.throws(() => A.check(`a${c}b.txt`, 5, txt), /line break/);
const odd = path.join(tmp, 'a\u2028b'); fs.mkdirSync(odd); fs.writeFileSync(path.join(odd, 'a.txt'), 'x');
assert.throws(() => A.inspect(path.join(odd, 'a.txt')), /folder with a line break/);

// saving stays in the folder and never overwrites
const dir = path.join(tmp, 'saved');
const saved = ['..\\..\\x.png', '../../x.png', 'CON.png', 'image.png', 'image.png', ''].map((n) => A.save(dir, n, txt));
assert.strictEqual(new Set(saved).size, saved.length);
for (const f of saved) { assert.strictEqual(path.dirname(f), dir); assert.strictEqual(fs.readFileSync(f, 'utf8'), 'hello'); }

// the newest picture, whatever else is there
const shots = path.join(tmp, 'shots'); fs.mkdirSync(shots);
assert.strictEqual(A.newestImage(shots), null);
['old.png', 'new.jpg', 'newer.txt'].forEach((n, i) => { fs.writeFileSync(path.join(shots, n), txt); fs.utimesSync(path.join(shots, n), 1000 + i, 1000 + i); });
assert.strictEqual(path.basename(A.newestImage(shots)), 'new.jpg');

// a folder setting works on any computer, or says why not
assert.strictEqual(A.folder('  ', 's'), '');
assert.strictEqual(A.folder(tmp, 's'), path.resolve(tmp));
assert.strictEqual(A.folder('~', 's'), path.resolve(os.homedir()));
assert.strictEqual(A.folder('~/Pictures/x', 's'), path.join(os.homedir(), 'Pictures', 'x'));
for (const v of ['shots', './shots', '../shots', '~bob/shots']) assert.throws(() => A.folder(v, 'apiChat.x'), /apiChat\.x is .*full path/);
if (process.platform === 'win32') for (const v of ['\\shots', '/shots']) assert.throws(() => A.folder(v, 's'), /full path/);

// into the prompt and back
const two = [{ path: 'C:\\s\\a b.png', kind: 'image', size: 9 }, { path: 'C:\\s\\big.log', kind: 'text', size: 9e6 }];
for (const t of ['Why?\n- a list line', '', 'ultracode: go']) assert.deepStrictEqual(A.splitFiles(A.withFiles(t, two)), { text: t, names: ['a b.png', 'big.log'] });
assert.ok(/big\.log \(large: search it with Grep/.test(A.withFiles('x', two)));
assert.strictEqual(A.withFiles('plain', []), 'plain');
for (const t of ['plain', 'talk about <attached_files> tags', '']) assert.deepStrictEqual(A.splitFiles(t), { text: t, names: [] });
assert.strictEqual(A.titleOf('', ['a.png', 'b.log']), 'a.png, b.log');
assert.strictEqual(A.titleOf('ultracode: do  it', []), 'do it');

// only that file, only looking at it
const f = path.join(tmp, 'a.png'), ok = (tool, input) => A.isAttached(tool, input, [f]);
assert.ok(ok('Read', { file_path: f }) && ok('Grep', { path: f, pattern: 'x' }));
if (process.platform === 'win32') {
  assert.ok(ok('Read', { file_path: f.toUpperCase() }));
  assert.ok(!ok('Read', { file_path: f.slice(2) }), 'no drive: asks');
}
assert.ok(!ok('Read', { file_path: path.join(tmp, 'b.png') }) && !ok('Read', { file_path: tmp }) && !ok('Read', { file_path: path.join(f, '..', 'b.png') }));
assert.ok(!ok('Read', { file_path: 'a.png' }), 'a relative path asks');
assert.ok(!ok('Grep', { pattern: 'x' }) && !ok('Grep', { path: tmp }) && !ok('Edit', { file_path: f }) && !ok('Write', { file_path: f }) && !ok('Read', null));

// ---- the panel host
const settings = { attachmentsFolder: path.join(tmp, 'pasted'), screenshotsFolder: shots };
let panel, picked, dialogs = [], key = 'sk-test-key', keyGate = null;
const thing = () => ({ dispose() {}, show() {} });
const fake = {
  ConfigurationTarget: { Global: 1 }, StatusBarAlignment: { Left: 1, Right: 2 }, ViewColumn: { Beside: 2 }, Uri: { file: (p) => ({ fsPath: p }) },
  window: {
    createStatusBarItem: thing, showInputBox: async () => undefined, showOpenDialog: async (o) => { dialogs.push(o); return picked; },
    showWarningMessage() {}, showErrorMessage() {}, showInformationMessage() {}, setStatusBarMessage() {},
    createWebviewPanel: () => (panel = { title: '', posts: [], close: [],
      webview: { html: '', cspSource: 'x', postMessage(m) { panel.posts.push(m); }, onDidReceiveMessage(fn) { panel.say = fn; } },
      onDidDispose(fn) { panel.close.push(fn); }, dispose() { for (const fn of panel.close) fn(); } }),
  },
  commands: { registerCommand: (n, fn) => { fake.cmds[n] = fn; return thing(); } }, cmds: {},
  workspace: { workspaceFolders: undefined, getConfiguration: () => ({ get: (k, d) => (k in settings ? settings[k] : d), update: async (k, v, t) => { assert.strictEqual(t, 1); settings[k] = v; } }) },
};
const load = Module._load;
Module._load = function (request, ...rest) { return request === 'vscode' ? fake : load.call(this, request, ...rest); };
const procs = [];
cp.spawn = (exe, args) => {
  const p = new EventEmitter(); p.args = args; p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.input = '';
  p.stdin = { on() {}, end(t) { p.input = t; } }; p.kill = () => {}; procs.push(p); return p;
};
const state = new Map();
const ctx = { subscriptions: [], extensionPath: path.join(__dirname, '..'), globalStorageUri: { fsPath: path.join(tmp, 'store') },
  secrets: { get: async () => { if (keyGate) await keyGate; return key; }, store: async () => {}, delete: async () => {} },
  globalState: { get: (k, d) => (state.has(k) ? state.get(k) : d), update: async (k, v) => { state.set(k, v); } } };
const last = (type) => panel.posts.filter((m) => m.type === type).pop();
const count = (type) => panel.posts.filter((m) => m.type === type).length;
const wait = () => new Promise((r) => setTimeout(r, 40));
const cwd = path.join(tmp, 'work'); fs.mkdirSync(cwd);
const send = (text, files) => panel.say({ type: 'send', text, files, cwd, model: 'claude-haiku-5-5', effort: 'low', mode: 'default', advisor: false, autoReads: true });
// ask the bridge as the CLI's permission tool does; 'card' means the person would be asked
function ask(tool_name, input) {
  const args = procs[procs.length - 1].args;
  const env = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.apichat.env;
  return new Promise((done, fail) => {
    const cards = count('ask');
    const req = http.request({ host: '127.0.0.1', port: env.API_CHAT_PORT, path: '/ask', method: 'POST', headers: { 'x-token': env.API_CHAT_TOKEN } }, (res) => {
      let s = ''; res.on('data', (d) => (s += d)); res.on('end', () => done(count('ask') > cards ? 'card' : JSON.parse(s).behavior)); });
    const look = setInterval(() => {
      if (count('ask') > cards) { clearInterval(look); panel.say({ type: 'answer', id: last('ask').id, decision: 'deny' }); }
    }, 10);
    req.on('close', () => clearInterval(look));
    req.on('error', fail); req.end(JSON.stringify({ tool_name, input }));
  });
}

(async () => {
  require('../extension.js').activate(ctx);
  fake.cmds['apiChat.open']();

  // pasted bytes are saved, and the reply carries the page's own reference
  await panel.say({ type: 'attach', ref: 'r1', name: 'image.png', data: new Uint8Array(txt) });
  const a = last('attached');
  assert.strictEqual(a.ref, 'r1'); assert.strictEqual(a.name, 'image.png'); assert.ok(!('path' in a), 'the page is not told the path');
  await panel.say({ type: 'attach', ref: 'r2', name: 'a.exe', data: new Uint8Array([77, 0]) });
  assert.strictEqual(last('refused').ref, 'r2'); assert.ok(/a\.exe/.test(last('refused').text));

  // picked files are used where they are; a BMP goes to the page to be converted
  const log = path.join(tmp, 'session.txt'), bmp = path.join(tmp, 's.bmp');
  fs.writeFileSync(log, 'line'); fs.writeFileSync(bmp, 'BM');
  picked = [{ fsPath: log }, { fsPath: bmp }];
  await panel.say({ type: 'pickFiles' });
  assert.strictEqual(count('picked'), 1);
  const b = last('attached'); assert.strictEqual(b.name, 'session.txt'); assert.strictEqual(last('convert').name, 's.bmp');
  await panel.say({ type: 'newestShot' });
  const c = last('attached'); assert.strictEqual(c.name, 'new.jpg');
  await panel.say({ type: 'detach', id: c.id });

  // screenshots: a folder that works asks nothing; otherwise the person picks one and it is kept
  const shot = async (value, pick) => {
    settings.screenshotsFolder = value; picked = pick; dialogs = [];
    const was = [count('attached'), count('refused')];
    await panel.say({ type: 'newestShot' });
    assert.strictEqual(panel.posts[panel.posts.length - 1].type, 'picked', 'the page is always told');
    assert.strictEqual(last('picked').ok, count('attached') > was[0]);
    const r = { asked: dialogs.length, attached: count('attached') - was[0], refused: count('refused') - was[1], kept: settings.screenshotsFolder };
    if (r.attached) await panel.say({ type: 'detach', id: last('attached').id });
    return r;
  };
  const none = path.join(tmp, 'none'); fs.mkdirSync(none);
  const pick = [{ fsPath: shots }], missing = path.join(tmp, 'missing');
  assert.deepStrictEqual(await shot(shots, pick), { asked: 0, attached: 1, refused: 0, kept: shots });
  assert.deepStrictEqual(await shot('', undefined), { asked: 1, attached: 0, refused: 0, kept: '' }, 'cancelled');
  assert.deepStrictEqual(await shot('', pick), { asked: 1, attached: 1, refused: 0, kept: shots });
  assert.ok(dialogs[0].canSelectFolders && !dialogs[0].canSelectFiles);
  for (const bad of ['shots', missing, none]) assert.deepStrictEqual(await shot(bad, pick), { asked: 1, attached: 1, refused: 1, kept: shots }, bad);
  assert.deepStrictEqual(await shot('', [{ fsPath: none }]), { asked: 1, attached: 0, refused: 1, kept: none });
  assert.ok(/No picture in/.test(last('refused').text));

  // a relative folder for pasted files is refused, not guessed at
  const keep = settings.attachmentsFolder; settings.attachmentsFolder = 'pasted';
  await panel.say({ type: 'attach', ref: 'r3', name: 'image.png', data: new Uint8Array(txt) });
  assert.strictEqual(last('refused').ref, 'r3'); assert.ok(/attachmentsFolder is "pasted"/.test(last('refused').text));
  settings.attachmentsFolder = keep;

  // no key: nothing starts and the page is told to keep the message
  key = ''; await send('look', [a.id, b.id]);
  assert.strictEqual(procs.length, 0); assert.strictEqual(last('sendFailed').started, false);
  key = 'sk-test-key';

  // two sends at once start one run; the prompt names both files and not the removed one
  let open; keyGate = new Promise((r) => { open = r; });
  const s1 = send('look', [a.id, b.id]), s2 = send('look', [a.id, b.id]); open(); await s1; await s2; keyGate = null;
  assert.strictEqual(procs.length, 1, 'one run');
  assert.deepStrictEqual(last('accepted').files, ['image.png', 'session.txt']);
  const parts = A.splitFiles(procs[0].input);
  assert.strictEqual(parts.text, 'look'); assert.strictEqual(parts.names.length, 2);
  assert.ok(procs[0].input.includes(log) && !procs[0].input.includes('new.jpg'));

  // what the attachment allows, and what still asks
  const pastedPath = path.join(settings.attachmentsFolder, parts.names[0]);
  assert.strictEqual(await ask('Read', { file_path: log }), 'allow');
  assert.strictEqual(await ask('Grep', { path: log, pattern: 'x' }), 'allow');
  assert.strictEqual(await ask('Read', { file_path: pastedPath }), 'allow');
  assert.strictEqual(await ask('Read', { file_path: bmp }), 'card');
  assert.strictEqual(await ask('Edit', { file_path: log }), 'card');
  assert.strictEqual(await ask('Grep', { path: settings.attachmentsFolder, pattern: 'x' }), 'card');

  // the conversation keeps its files; a new one does not
  procs[0].stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', session_id: 'conv-1' }) + '\n'));
  procs[0].emit('close'); await wait();
  const conv = state.get('apiChat.conversations')[0];
  assert.strictEqual(conv.title, 'look'); assert.deepStrictEqual(conv.files, [pastedPath, log]);
  await panel.say({ type: 'new' }); await send('hi', []);
  assert.strictEqual(procs[1].input, 'hi'); assert.strictEqual(await ask('Read', { file_path: log }), 'card');
  procs[1].emit('close');
  await panel.say({ type: 'pick', id: 'conv-1' }); await send('again', []);
  assert.strictEqual(await ask('Read', { file_path: log }), 'allow');

  // the CLI failing to start gives the message and the files back
  procs[2].emit('close'); picked = [{ fsPath: log }]; await panel.say({ type: 'pickFiles' }); const d = last('attached');
  await send('', [d.id]); procs[3].emit('error', Object.assign(new Error('x'), { code: 'ENOENT' }));
  assert.strictEqual(last('sendFailed').started, true); assert.strictEqual(last('sendFailed').files[0].name, 'session.txt');
  await panel.say({ type: 'detach', id: last('sendFailed').files[0].id });

  // a file that went away is named, and nothing is sent
  const gone = path.join(tmp, 'gone.txt'); fs.writeFileSync(gone, 'x'); picked = [{ fsPath: gone }];
  await panel.say({ type: 'pickFiles' }); const e = last('attached'); fs.renameSync(gone, gone + '.moved');
  await send('look', [e.id]);
  assert.strictEqual(procs.length, 4); assert.ok(/gone\.txt/.test(last('sendFailed').text));

  // the permission file cannot be written: nothing starts and the page gets its answer
  const write = fs.writeFileSync; fs.writeFileSync = () => { throw new Error('disk full'); };
  try { await send('look', []); } finally { fs.writeFileSync = write; }
  assert.strictEqual(procs.length, 4); assert.ok(/disk full/.test(last('sendFailed').text));

  // ten at most
  picked = Array.from({ length: 12 }, () => ({ fsPath: log })); await panel.say({ type: 'pickFiles' });
  assert.ok(/10 files/.test(last('refused').text));

  // a panel closed while the key is being read starts nothing
  keyGate = new Promise((r) => { open = r; }); const s3 = send('late', []); panel.dispose(); open(); await s3;
  assert.strictEqual(procs.length, 4);
  console.log('attachments.test.js: ok');
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
