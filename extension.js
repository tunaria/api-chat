// API Chat: a panel that runs the Claude CLI in print mode, billed to an API key kept in the
// editor's SecretStorage. Every permission request (from the main agent or any subagent it
// delegates to) is routed to the panel through permission-mcp.js for the person to answer.
const vscode = require('vscode');
const cp = require('child_process');
const { eventLevel, eventArgs, eventRows, denialRows, stderrRows } = require('./events.js');
const fs = require('fs');
const path = require('path');
const os = require('os');
const allowStore = require('./allows.js');
const http = require('http');
const crypto = require('crypto');
const permit = require('./permit.js');
const { insideRoots } = permit;
const { budgetUsd, spendArgs, hitBudget, budgetLine } = require('./spend.js');
const costGuard = require('./cost');
const attach = require('./attachments.js');

const KEY = 'apiChat.anthropicKey';
const PREFS = 'apiChat.prefs';
const CONVS = 'apiChat.conversations';
const CTX = 'apiChat.context'; // { [folderPath]: text }
const ALLOWS = 'apiChat.allows'; // { [folder]: { tools, prefixes } }, see allows.js
const ALLOW_ALL = 'apiChat.allowAll'; // { [folder]: true } where Allow everything is on, see permit.js
const READ_TOOLS = ['Read', 'Glob', 'Grep', 'LS', 'TodoWrite'];
const SHELL = new Set(['Bash', 'PowerShell']);
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const MODELS = new Set(['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
const FALLBACK_MODEL = 'claude-sonnet-5-5';
const NEEDS_FALLBACK = new Set(['claude-opus-5-5', 'claude-fable-5-2']); // big models can be overloaded
const ADVISOR_DESC = 'Senior advisor. Consult before committing to a plan, when stuck, when a fix touched more than one file, '
  + 'for root-cause analysis and code review. Returns a short recommendation, not code edits.';
const ADVISOR_PROMPT = 'You are a senior engineer acting as an advisor. Read the question you are given, then look at the relevant '
  + 'files with Read, Glob and Grep only; never change anything. Answer with a concise recommendation (what to do and why), '
  + 'the main risks or things that could go wrong, and anything the caller should check first. Keep it short; no code edits.';
const ADVISOR_HINT = 'An "advisor" agent is available: consult it (Agent tool, subagent_type "advisor") for plans, reviews and hard calls; do routine execution yourself.';
// --agents JSON for the advisor
const advisorAgents = (model) => JSON.stringify({ advisor: { description: ADVISOR_DESC, prompt: ADVISOR_PROMPT, model, tools: ['Read', 'Glob', 'Grep'] } });
// one-line token/cache/cost summary from a stream-json result event
function usageLine(r) {
  const u = r.usage || {};
  const n = (x) => Number(x) || 0;
  const inp = n(u.input_tokens), cr = n(u.cache_read_input_tokens), cw = n(u.cache_creation_input_tokens), out = n(u.output_tokens);
  const totalIn = inp + cr + cw;
  const pct = totalIn ? Math.round((cr / totalIn) * 100) : 0;
  const k = (x) => (x >= 1000 ? (x / 1000).toFixed(1) + 'k' : String(x));
  let s = `Tokens: ${k(totalIn)} in (${pct}% from cache, ${k(cw)} written to cache) · ${k(out)} out`;
  if (typeof r.total_cost_usd === 'number') s += ` · cost $${r.total_cost_usd.toFixed(4)}`;
  return s;
}
// tools that never get an "Always allow": each call changes files or reaches the network
const NO_ALWAYS = new Set([...EDIT_TOOLS, 'WebFetch', 'WebSearch']);
const canAlways = (name) => !NO_ALWAYS.has(name) && !allowStore.neverAlways(name);
const cfg = () => vscode.workspace.getConfiguration('apiChat');
const redactor = (key) => (t) => (key ? String(t).split(key).join('[redacted]') : String(t));
// CLI project folder name for a working folder (~/.claude/projects/<slug>)
const slugOf = (cwd) => String(cwd || '').replace(/[^A-Za-z0-9]/g, '-');

function findClaude() {
  const custom = String(cfg().get('claudePath') || '').trim();
  if (custom) return custom;
  const roots = ['.antigravity', '.antigravity-ide', '.vscode', '.vscode-insiders', '.cursor'].map((d) => path.join(os.homedir(), d, 'extensions'));
  const hits = [];
  for (const r of roots) {
    let dirs = [];
    try { dirs = fs.readdirSync(r); } catch { continue; }
    for (const d of dirs) {
      if (!d.startsWith('anthropic.claude-code-')) continue;
      const exe = path.join(r, d, 'resources', 'native-binary', process.platform === 'win32' ? 'claude.exe' : 'claude');
      if (fs.existsSync(exe)) hits.push({ exe, mtime: fs.statSync(exe).mtimeMs });
    }
  }
  hits.sort((a, b) => b.mtime - a.mtime);
  if (hits.length) return hits[0].exe;
  const local = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  return fs.existsSync(local) ? local : 'claude';
}

async function getKey(ctx, ask) {
  let k = await ctx.secrets.get(KEY);
  if (!k || ask) {
    k = await vscode.window.showInputBox({ prompt: 'Anthropic API key', password: true, ignoreFocusOut: true });
    if (k) await ctx.secrets.store(KEY, k.trim());
  }
  return k && k.trim();
}

// Panels that are open now, so a reload can tell whether one is mid-run and reopen them afterwards.
const panels = new Set();

// Reload this extension's own code without restarting the window or any other extension.
// The new files are loaded first; the running copy is shut down only once they have loaded.
// Not picked up this way: package.json (command titles in the palette, settings definitions).
function reload(ctx) {
  if ([...panels].some((p) => p.busy())) {
    vscode.window.showWarningMessage('API Chat: a run is still going. Press Stop or wait for it to finish, then reload.');
    return false;
  }
  const root = __dirname.toLowerCase() + path.sep;
  const own = Object.keys(require.cache).filter((k) => {
    const low = k.toLowerCase();
    return low.startsWith(root) && !low.slice(root.length).startsWith('node_modules' + path.sep);
  });
  const kept = own.map((k) => [k, require.cache[k]]);
  for (const k of own) delete require.cache[k];
  let fresh;
  try { fresh = require(__filename); }
  catch (e) {
    for (const [k, v] of kept) require.cache[k] = v;
    vscode.window.showErrorMessage('API Chat did not reload; the copy that was running is still in use. ' + ((e && e.message) || e));
    return false;
  }
  const ids = [...panels].map((p) => p.id());
  for (const p of [...panels]) p.panel.dispose();
  for (const d of ctx.subscriptions.splice(0)) { try { d.dispose(); } catch { /* already gone */ } }
  fresh.activate(ctx, ids);
  vscode.window.setStatusBarMessage('API Chat reloaded', 4000);
  return true;
}

function activate(ctx, reopen) {
  // Fable 5.2 replaced Fable 5.1 in the model lists; move a saved 5.1 choice so the panel shows it.
  const saved = ctx.globalState.get(PREFS, {});
  if (saved && (saved.model === 'claude-fable-5-1' || saved.advisorModel === 'claude-fable-5-1')) {
    const up = (x) => (x === 'claude-fable-5-1' ? 'claude-fable-5-2' : x);
    ctx.globalState.update(PREFS, Object.assign({}, saved, { model: up(saved.model), advisorModel: up(saved.advisorModel) }));
  }
  // The panel is otherwise reachable only from the command palette; a status bar button makes it findable.
  const button = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  button.text = '$(comment-discussion) API Chat';
  button.tooltip = 'Open an API Chat panel (billed to your own API key)';
  button.command = 'apiChat.open';
  button.show();
  ctx.subscriptions.push(button);
  const again = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  again.text = '$(refresh)';
  again.tooltip = 'Reload API Chat (this extension only; the window, other extensions and their sessions keep running)';
  again.command = 'apiChat.reload';
  again.show();
  ctx.subscriptions.push(again, vscode.commands.registerCommand('apiChat.reload', () => reload(ctx)));
  // after a reload: put back the panels that were open, each on the conversation it had
  for (const id of reopen || []) openPanel(ctx, id);
  ctx.subscriptions.push(
    vscode.commands.registerCommand('apiChat.setKey', () => getKey(ctx, true)),
    vscode.commands.registerCommand('apiChat.clearKey', async () => { await ctx.secrets.delete(KEY); vscode.window.showInformationMessage('API Chat key cleared.'); }),
    vscode.commands.registerCommand('apiChat.open', () => openPanel(ctx)),
  );
  require('./direct-commands').register(ctx, getKey);
}

// CLI transcript lookup: ~/.claude/projects/<slug>/<id>.jsonl
function findTranscript(cwd, id) {
  const base = path.join(os.homedir(), '.claude', 'projects');
  const direct = path.join(base, slugOf(cwd), id + '.jsonl');
  if (fs.existsSync(direct)) return direct;
  let dirs = [];
  try { dirs = fs.readdirSync(base); } catch { return null; }
  for (const d of dirs) { const f = path.join(base, d, id + '.jsonl'); if (fs.existsSync(f)) return f; }
  return null;
}
function readHistory(file) {
  const out = [];
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch { return out; }
  for (const line of lines) {
    if (!line.trim()) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.isMeta) continue; // notes the CLI adds for itself, such as an image's size
    if (!e.message || (e.type !== 'user' && e.type !== 'assistant')) continue;
    const sub = !!e.isSidechain;
    const c = e.message.content;
    const you = (t) => { const { text, names } = attach.splitFiles(t); out.push({ type: 'you', text, files: names, sub }); };
    if (e.type === 'user') {
      if (typeof c === 'string') you(c);
      else if (Array.isArray(c)) for (const p of c) if (p.type === 'text') you(p.text);
    } else if (Array.isArray(c)) {
      for (const p of c) {
        if (p.type === 'text') out.push({ type: 'text', text: p.text, sub });
        else if (p.type === 'tool_use') out.push({ type: 'tool', text: p.name, sub });
      }
    }
  }
  return out;
}

function openPanel(ctx, resumeId) {
  const g = ctx.globalState;
  const panel = vscode.window.createWebviewPanel('apiChat', 'API Chat', vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true });
  const nonce = crypto.randomBytes(16).toString('base64');
  panel.webview.html = fs.readFileSync(path.join(ctx.extensionPath, 'media', 'chat.html'), 'utf8')
    .split('{{CSP_SOURCE}}').join(panel.webview.cspSource).split('{{NONCE}}').join(nonce);
  const ws = vscode.workspace.workspaceFolders;
  let sessionId = null, proc = null, spent = 0;
  let starting = false, closed = false; // a send that is still reading the key; the panel is gone
  const post = (m) => panel.webview.postMessage(m);
  const entry = { panel, busy: () => !!proc || starting, id: () => sessionId };
  panels.add(entry);
  panel.onDidDispose(() => panels.delete(entry));

  const convs = () => g.get(CONVS, []);
  const saveConvs = (list) => g.update(CONVS, list);
  const sendConvs = () => post({ type: 'convs', list: convs().slice().sort((a, b) => b.updated - a.updated), current: sessionId });
  const ctxFor = (cwd) => (g.get(CTX, {})[cwd] || '');
  // Cost guard: what the open conversation was started with, and when its cache runs out.
  const conv = () => (sessionId ? convs().find((x) => x.id === sessionId) : null);
  const guardCur = (p) => ({ model: p.model, advisor: p.advisor !== false, advisorModel: p.advisorModel, autoReads: !!p.autoReads,
    context: crypto.createHash('sha256').update(ctxFor(p.cwd).trim()).digest('hex').slice(0, 16) });
  const sendGuard = () => {
    const c = conv(), p = Object.assign({}, prefs, g.get(PREFS, {}));
    const long = p.longCache !== false;
    const base = c ? (c.base || { model: c.model }) : null;
    post({ type: 'guard', notes: costGuard.guardNotes(base, guardCur(p), c ? c.ctx || 0 : 0, long),
      cache: c ? costGuard.cacheState({ lastAt: c.lastAt, tokens: c.ctx, model: c.model, longCache: c.longCache !== false, nextLong: long }) : null });
  };

  // Pick up print-mode (sdk-cli) sessions the CLI saved on disk that the list doesn't know about,
  // e.g. runs from before an extension reload. Only the workspace folders' own projects are read,
  // and only the first 256 KB of recent transcripts.
  function importTranscripts() {
    const root = path.join(os.homedir(), '.claude', 'projects');
    const known = new Set(convs().map((c) => c.id)), found = [];
    const cutoff = Date.now() - 30 * 86400000;
    const dirs = [...new Set((ws || []).map((f) => slugOf(f.uri.fsPath)))];
    for (const d of dirs) {
      let files = []; try { files = fs.readdirSync(path.join(root, d)); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith('.jsonl')) continue;
        const id = f.slice(0, -6);
        if (known.has(id)) continue;
        const fp = path.join(root, d, f);
        let st; try { st = fs.statSync(fp); } catch { continue; }
        if (st.mtimeMs < cutoff) continue;
        let head = '';
        try { const fd = fs.openSync(fp, 'r'); const b = Buffer.alloc(Math.min(st.size, 262144)); fs.readSync(fd, b, 0, b.length, 0); fs.closeSync(fd); head = b.toString('utf8'); } catch { continue; }
        if (!head.includes('"entrypoint":"sdk-cli"')) continue;
        let cwd = '', title = '', model = '';
        for (const line of head.split('\n')) {
          let ev; try { ev = JSON.parse(line); } catch { continue; }
          if (!cwd && ev.cwd) cwd = ev.cwd;
          if (!model && ev.message && ev.message.model) model = ev.message.model;
          if (!title && ev.type === 'user' && !ev.isMeta && ev.message) {
            const c = ev.message.content;
            const t = typeof c === 'string' ? c : Array.isArray(c) ? (c.find((x) => x.type === 'text') || {}).text : '';
            if (t) { const s = attach.splitFiles(t); title = attach.titleOf(s.text, s.names); }
          }
          if (cwd && title && model) break;
        }
        if (title) found.push({ id, title, cwd, model, updated: st.mtimeMs, cost: 0 });
      }
    }
    if (found.length) saveConvs(convs().concat(found));
  }
  importTranscripts();

  // Attached files. The panel page knows a file by an id and a name; its path stays here, so the page
  // cannot name a path to be read. convFiles are the paths this conversation may read without a card.
  const files = new Map(); // waiting to be sent, by id
  let convFiles = [];
  const folderSetting = (name) => attach.folder(cfg().get(name, ''), 'apiChat.' + name);
  const facts = (f) => ({ id: f.id, name: f.name, size: f.size });
  const refuse = (ref, e) => post({ type: 'refused', ref, text: String((e && e.message) || e) });
  const room = () => { if (files.size >= attach.MAX_FILES) throw new Error(`A message takes ${attach.MAX_FILES} files at most.`); };
  const addFile = (f, ref, data) => {
    f.id = crypto.randomBytes(8).toString('hex'); files.set(f.id, f);
    post(Object.assign({ type: 'attached', ref }, facts(f), data ? { data: new Uint8Array(data) } : {}));
  };
  function addInPlace(file) {
    try {
      room();
      const f = attach.inspect(file);
      if (f.kind === 'bmp') { post({ type: 'convert', name: f.name, data: new Uint8Array(fs.readFileSync(file)) }); return true; }
      addFile(f, undefined, f.kind === 'image' ? fs.readFileSync(file) : null); // the bytes are for the thumbnail
      return true;
    } catch (e) { refuse(undefined, e); return false; }
  }
  // Attach the newest screenshot. With no folder set, or none that works, the person picks one and
  // it is remembered in their own settings. True when a picture was attached.
  async function newestShot() {
    const attachFrom = (dir) => {
      const shot = attach.newestImage(dir);
      if (!shot) throw new Error('No picture in ' + dir + '.');
      return addInPlace(shot);
    };
    let dir = '';
    try {
      dir = folderSetting('screenshotsFolder');
      if (dir) return attachFrom(dir);
    } catch (e) { refuse(undefined, e); }
    const start = [dir, path.join(os.homedir(), 'Pictures'), os.homedir()].find((d) => d && fs.existsSync(d));
    const got = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, openLabel: 'Use this folder',
      title: 'Which folder are your screenshots saved in?', defaultUri: start && vscode.Uri.file(start) });
    if (!got || !got[0]) return false;
    try {
      await cfg().update('screenshotsFolder', got[0].fsPath, vscode.ConfigurationTarget.Global);
      return attachFrom(got[0].fsPath);
    } catch (e) { refuse(undefined, e); return false; }
  }
  function addBytes(m) {
    try {
      room();
      const bytes = Buffer.from(m.data), name = String(m.name || 'file');
      const kind = attach.check(name, bytes.length, bytes.subarray(0, 8192));
      if (kind === 'bmp') throw new Error(`${name} could not be converted to PNG.`);
      const file = attach.save(folderSetting('attachmentsFolder') || path.join(ctx.globalStorageUri.fsPath, 'attachments'), name, bytes);
      addFile({ name, path: file, size: bytes.length, kind }, m.ref);
    } catch (e) { refuse(m.ref, e); }
  }

  const prefs = Object.assign({ model: String(cfg().get('defaultModel', 'claude-sonnet-5-5')),
    advisor: cfg().get('advisor', true) !== false, advisorModel: String(cfg().get('advisorModel', 'claude-opus-5-5')), effort: 'high', mode: 'default', autoReads: true, ultracode: false, budget: '', longCache: cfg().get('longCache', true) !== false,
    cwd: ws ? ws[0].uri.fsPath : os.homedir(), extraDirs: '' }, g.get(PREFS, {}));
  const sendInit = () => { post({ type: 'init', budgetDefault: budgetUsd('', cfg().get('maxBudgetUsd', 2)), prefs: Object.assign({}, prefs, g.get(PREFS, {})), context: ctxFor(Object.assign({}, prefs, g.get(PREFS, {})).cwd) }); sendConvs(); };
  sendInit();

  // Permission bridge: permission-mcp.js POSTs here; the answer comes from the panel's buttons.
  const token = crypto.randomBytes(24).toString('hex');
  const pending = new Map();
  let run = { mode: 'default', autoReads: false, allowAll: false, roots: [] }; // settings of the run in progress
  // Allow everything, per working folder: the CLI runs in bypassPermissions mode and the bridge
  // answers every request "allow" without a card, in case the CLI still asks
  const allowAllFor = (cwd) => permit.allowAllOn(g.get(ALLOW_ALL, {}), cwd);
  const sendAllowAll = (cwd) => post({ type: 'allowAll', on: allowAllFor(cwd) });
  // "Always" rules belong to the working folder (allowCwd) and are saved, so they hold across
  // conversations and restarts until removed in the panel
  let alwaysAllow = new Set();     // non-shell tool names approved in this folder
  let prefixes = new Set();        // shell command prefixes approved in this folder
  let allowCwd = '';
  const subTools = new Set(); // tool_use ids issued inside a subagent
  const sendAllows = () => post({ type: 'allows', tools: [...alwaysAllow], prefixes: [...prefixes] });
  const loadAllows = (cwd) => {
    allowCwd = cwd; ({ tools: alwaysAllow, prefixes } = allowStore.load(g.get(ALLOWS, {}), cwd)); sendAllows();
  };
  // The saved store is the one truth: a change is applied to it (not written from this panel's copy)
  // and the panel's copy is read back from it, so panels open on the same folder cannot undo each other
  const changeAllows = (edit) => {
    const next = allowStore.change(g.get(ALLOWS, {}), allowCwd, edit);
    ({ tools: alwaysAllow, prefixes } = allowStore.load(next, allowCwd)); sendAllows();
    return g.update(ALLOWS, next).then(undefined, (e) => post({ type: 'err', text: 'Could not save the allow rules: ' + e }));
  };
  // after a new "Always", answer the cards already waiting that the new rule covers
  const sweepPending = () => {
    for (const [id, f] of pending) {
      const covered = f.isShell ? permit.commandCovered(f.cmd, prefixes, run.roots) : alwaysAllow.has(f.tool);
      if (covered) { pending.delete(id); f.done('allow'); post({ type: 'answered', id }); }
    }
  };
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/ask' || req.headers['x-token'] !== token) {
      res.statusCode = 403; return res.end(JSON.stringify({ behavior: 'deny', message: 'Permission request rejected.' }));
    }
    let s = '';
    req.on('data', (d) => (s += d));
    req.on('end', () => {
      let a; try { a = JSON.parse(s); } catch { res.statusCode = 400; return res.end(); }
      const reply = (decision) => res.end(JSON.stringify(decision === 'deny'
        ? { behavior: 'deny', message: 'The person denied this.' }
        : { behavior: 'allow', updatedInput: a.input }));
      const isShell = SHELL.has(a.tool_name);
      const cmd = isShell && a.input ? a.input.command : null;
      // read the folder's rules again, in case another panel removed one while this run was going
      if (allowCwd) loadAllows(allowCwd);
      if (run.allowAll || allowAllFor(run.roots[0])) return reply('allow');
      if (!isShell && alwaysAllow.has(a.tool_name)) return reply('allow');
      // a file the person attached to this conversation may be looked at: that file only
      if (attach.isAttached(a.tool_name, a.input, convFiles)) return reply('allow');
      // honor the panel's own settings when the CLI still asks (e.g. a path outside its folders)
      const fp = a.input && (a.input.file_path || a.input.notebook_path || a.input.path);
      // reads are auto-allowed only inside the working and extra folders (no path = the working folder)
      const inRoots = (x) => x === undefined || x === '' || (typeof x === 'string' && insideRoots(path.resolve(run.roots[0] || '', x), run.roots));
      if (run.autoReads && READ_TOOLS.includes(a.tool_name) && (a.tool_name === 'TodoWrite' || inRoots(fp))) return reply('allow');
      if (run.mode === 'acceptEdits' && EDIT_TOOLS.has(a.tool_name) && typeof fp === 'string' && insideRoots(fp, run.roots)) return reply('allow');
      // a chained command is covered only when every part matches a saved prefix on its own
      if (isShell && permit.commandCovered(cmd, prefixes, run.roots)) return reply('allow');
      const newPrefixes = isShell ? permit.shellPrefixes(cmd, run.roots) : null;
      const prefix = newPrefixes && newPrefixes.length ? newPrefixes.join(' + ') : null;
      const id = crypto.randomBytes(8).toString('hex');
      pending.set(id, { tool: a.tool_name, isShell, cmd, done: (decision) => {
        const added = (decision === 'always' && !isShell && canAlways(a.tool_name)) || (decision === 'prefix' && !!prefix);
        if (added) changeAllows(isShell ? { addPrefixes: newPrefixes } : { addTools: [a.tool_name] });
        reply(decision === 'deny' ? 'deny' : 'allow');
        if (added) sweepPending();
      } });
      post({ type: 'ask', id, tool: a.tool_name, shell: isShell, prefix, always: !isShell && canAlways(a.tool_name), sub: subTools.has(a.tool_use_id), input: JSON.stringify(a.input, null, 2).slice(0, 4000) });
    });
  });
  server.listen(0, '127.0.0.1');

  // one permission config per panel: it carries this panel's port and token
  const mcpFile = path.join(ctx.globalStorageUri.fsPath, 'mcp-' + crypto.randomBytes(6).toString('hex') + '.json');
  fs.mkdirSync(path.dirname(mcpFile), { recursive: true });

  const denyAll = () => { const waiting = [...pending.values()]; pending.clear(); for (const f of waiting) f.done('deny'); };
  const resetConv = () => { sessionId = null; panel.title = 'API Chat'; subTools.clear(); convFiles = []; };
  const busyMsg = () => post({ type: 'sys', text: 'Still running; press Stop first.' });

  let handle = null;
  panel.webview.onDidReceiveMessage(handle = async (m) => {
    // reopened by a reload: once the page is up, pick the conversation this panel had
    if (m.type === 'ready' && resumeId) { const id = resumeId; resumeId = null; setTimeout(() => handle({ type: 'pick', id }), 0); }
    if (m.type === 'answer') { const f = pending.get(m.id); if (f) { pending.delete(m.id); f.done(m.decision); } return; }
    if (m.type === 'ready') { sendInit(); if (!proc) loadAllows(Object.assign({}, prefs, g.get(PREFS, {})).cwd); else sendAllows(); sendGuard(); sendAllowAll(Object.assign({}, prefs, g.get(PREFS, {})).cwd); return; }
    if (m.type === 'allowAll') {
      await g.update(ALLOW_ALL, permit.setAllowAll(g.get(ALLOW_ALL, {}), m.cwd, !!m.on));
      sendAllowAll(m.cwd);
      const sameFolder = !proc || permit.folderKey(m.cwd) === permit.folderKey(run.roots[0] || '');
      if (m.on && sameFolder) {
        // the cards already waiting are answered at once
        const waiting = [...pending.entries()]; pending.clear();
        for (const [id, f] of waiting) { f.done('allow'); post({ type: 'answered', id, why: 'Allow everything' }); }
      } else if (!m.on && proc && run.allowAll) post({ type: 'sys', text: 'Allow everything is off from the next run; this run carries on without asking.' });
      return;
    }
    if (m.type === 'removeAllow') {
      changeAllows({ removeTools: m.tool ? [m.tool] : [], removePrefixes: m.prefix ? [m.prefix] : [] }); return;
    }
    if (m.type === 'stop') { denyAll(); if (proc) proc.kill(); return; }
    if (m.type === 'prefs') { await g.update(PREFS, Object.assign({}, g.get(PREFS, {}), m.prefs)); sendGuard(); return; }
    if (m.type === 'getContext') { post({ type: 'context', text: ctxFor(m.cwd) }); if (!proc) loadAllows(m.cwd); sendAllowAll(m.cwd); return; }
    if (m.type === 'setContext') {
      const all = Object.assign({}, g.get(CTX, {}));
      if (m.text && m.text.trim()) all[m.cwd] = m.text; else delete all[m.cwd];
      await g.update(CTX, all); sendGuard(); return;
    }
    if (m.type === 'attach') { addBytes(m); return; }
    if (m.type === 'detach') { files.delete(m.id); return; } // the file itself is left alone
    if (m.type === 'pickFiles') {
      // the page holds a send back until it hears 'picked', so it is always told
      try {
        const got = await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: 'Attach', title: 'Attach to API Chat' });
        for (const uri of got || []) addInPlace(uri.fsPath);
      } finally { post({ type: 'picked' }); }
      return;
    }
    if (m.type === 'newestShot') {
      let ok = false;
      try { ok = await newestShot(); } finally { post({ type: 'picked', ok }); } // ok clears an earlier reason
      return;
    }
    if (m.type === 'new') { if (proc || starting) return busyMsg(); resetConv(); post({ type: 'clear' }); post({ type: 'sys', text: 'New conversation.' }); sendConvs(); sendGuard(); return; }
    if (m.type === 'pick') {
      if (proc || starting) return busyMsg();
      const c = convs().find((x) => x.id === m.id); if (!c) return;
      resetConv(); sessionId = c.id; convFiles = c.files || []; loadAllows(c.cwd);
      // prefixes saved with a conversation by earlier versions move to its folder, once
      if (c.prefixes && c.prefixes.length) {
        changeAllows({ addPrefixes: c.prefixes });
        const list = convs(); const old = list.find((x) => x.id === c.id); if (old) { delete old.prefixes; saveConvs(list); }
      }
      post({ type: 'clear' });
      const f = findTranscript(c.cwd, c.id);
      if (!f) post({ type: 'sys', text: 'Transcript not found; the conversation will still resume.' });
      else for (const h of readHistory(f)) post(h);
      panel.title = 'API Chat: ' + c.title; post({ type: 'resumed', cwd: c.cwd, model: c.model, context: ctxFor(c.cwd) }); sendAllowAll(c.cwd);
      post({ type: 'sys', text: `Resuming "${c.title}"` + (c.cost ? ` · spent so far $${c.cost.toFixed(3)}` : '') });
      sendConvs(); sendGuard(); return;
    }
    if (m.type === 'delete') {
      if (proc && m.id === sessionId) return busyMsg();
      await saveConvs(convs().filter((x) => x.id !== m.id));
      if (m.id === sessionId) { resetConv(); post({ type: 'clear' }); }
      sendConvs(); return;
    }
    if (m.type !== 'send') return;
    // a send that did not start a run: the page keeps, or gets back, the message and its files
    const failed = (why, started) => post({ type: 'sendFailed', started: !!started, text: why, prompt: m.text, files: sent.map(facts) });
    const sent = (m.files || []).map((id) => files.get(id)).filter(Boolean);
    if (proc || starting) { failed('Still running; press Stop first.'); return; }
    loadAllows(m.cwd);
    let key;
    starting = true;
    try { key = await getKey(ctx, false); } catch (e) { failed('The API key could not be read: ' + e); return; } finally { starting = false; }
    if (closed) return;
    if (!key) { failed('No API key set.'); return; }
    for (const f of sent) {
      try { f.size = fs.statSync(f.path).size; } catch { failed(`${f.name} is no longer there. Remove it or attach it again.`); return; }
    }
    const names = sent.map((f) => f.name), prompt = attach.withFiles(m.text, sent);

    try { fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { apichat: {
      command: process.execPath,
      args: [path.join(ctx.extensionPath, 'permission-mcp.js')],
      env: { ELECTRON_RUN_AS_NODE: '1', API_CHAT_PORT: String(server.address().port), API_CHAT_TOKEN: token },
    } } })); } catch (e) { failed('The permission settings could not be saved: ' + e); return; }

    const mode = permit.MODES.has(m.mode) ? m.mode : 'default';
    const allowAll = allowAllFor(m.cwd);
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', m.model, '--permission-mode', permit.cliMode(mode, allowAll),
      '--mcp-config', mcpFile, '--permission-prompt-tool', 'mcp__apichat__approve'];
    if (EFFORTS.has(m.effort)) args.push('--effort', m.effort);
    if (NEEDS_FALLBACK.has(m.model)) args.push('--fallback-model', FALLBACK_MODEL);
    const budget = budgetUsd(m.budget, cfg().get('maxBudgetUsd', 2));
    args.push(...spendArgs({ budget, ultracode: !!m.ultracode }));
    const advisorOn = m.advisor !== false;
    if (advisorOn) args.push('--agents', advisorAgents(MODELS.has(m.advisorModel) ? m.advisorModel : 'claude-opus-5-5'));
    // no --allowedTools for reads: the CLI would then allow them on any path. Reads it asks about go
    // through the bridge, which allows them only inside the working and extra folders.
    const READ_HINT = 'Reading files is pre-approved only through the Read, Glob and Grep tools. Use them for every '
      + 'look at files or folders (listing, viewing, searching), including in subagents. Do not use Bash or PowerShell '
      + 'for ls, cat, head, find, grep, dir or Get-Content: each shell command needs the person to approve it.';
    const context = [m.autoReads ? READ_HINT : '', advisorOn ? ADVISOR_HINT : '', ctxFor(m.cwd).trim()].filter(Boolean).join(String.fromCharCode(10, 10));
    if (context) args.push('--append-system-prompt', context);
    for (const d of String(m.extraDirs || '').split(';').map((x) => x.trim()).filter(Boolean)) args.push('--add-dir', d);
    if (sessionId) args.push('--resume', sessionId);
    // hook results, compaction, retries and denials are shown in the panel (apiChat.showEvents)
    const showEvents = eventLevel(cfg().get('showEvents'));
    args.push(...eventArgs(showEvents));
    // wait for background tasks (subagents, long commands) up to apiChat.backgroundWaitCeilingMs;
    // the default 0 means however long they take, so print mode doesn't exit and stop the run partway
    const ceiling = Number(cfg().get('backgroundWaitCeilingMs', 0));
    const longCache = m.longCache !== false;
    const env = { ...process.env, ...costGuard.costEnv({ longCache, subagentModel: String(cfg().get('subagentModel', '') || '') }), ANTHROPIC_API_KEY: key,
      CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(Number.isFinite(ceiling) && ceiling > 0 ? Math.floor(ceiling) : 0) };
    const redact = redactor(key);
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    const firstTitle = attach.titleOf(m.text, names), runCwd = m.cwd, runModel = m.model;
    const resumed = !!sessionId, before = conv();
    const runBase = guardCur(m);
    post({ type: 'accepted', text: m.text, files: names });
    if (before) {
      for (const t of costGuard.guardNotes(before.base || { model: before.model }, runBase, before.ctx || 0, longCache)) post({ type: 'sys', text: t });
      const cs = costGuard.cacheState({ lastAt: before.lastAt, tokens: before.ctx, model: before.model, longCache: before.longCache !== false, nextLong: longCache });
      if (cs && Date.now() > cs.until) post({ type: 'sys', text: cs.cold });
    }
    const filesBefore = convFiles;
    convFiles = convFiles.concat(sent.map((f) => f.path)); for (const f of sent) files.delete(f.id);
    const giveBack = (e) => { convFiles = filesBefore; for (const f of sent) files.set(f.id, f); post({ type: 'err', text: spawnErr(e) }); failed('', true); };
    run = { mode, autoReads: !!m.autoReads, allowAll,
      roots: [m.cwd, ...String(m.extraDirs || '').split(';').map((x) => x.trim()).filter(Boolean)] };
    const exe = findClaude();
    const spawnErr = (e) => (e && e.code === 'ENOENT'
      ? `Claude CLI not found (${exe}). Install the Claude Code extension or the claude CLI, or set apiChat.claudePath to the claude executable.`
      : redact(e));
    try { proc = cp.spawn(exe, args, { cwd: runCwd, env, windowsHide: true }); }
    catch (e) { proc = null; giveBack(e); return; }
    const child = proc;
    proc.stdin.on('error', () => {}); // ENOENT also surfaces here; reported by proc 'error'
    proc.stdin.end(m.ultracode ? 'ultracode: ' + prompt : prompt);
    post({ type: 'busy', on: true });

    const touchConv = (cost) => {
      if (!sessionId) return;
      const list = convs(); let c = list.find((x) => x.id === sessionId);
      if (!c) { c = { id: sessionId, title: firstTitle, cwd: runCwd, model: runModel, updated: Date.now(), cost: 0, base: runBase }; list.push(c); }
      c.updated = Date.now(); c.model = runModel; c.base = runBase; if (convFiles.length) c.files = convFiles; c.cost = (c.cost || 0) + (cost || 0);
      saveConvs(list); sendConvs(); panel.title = 'API Chat: ' + c.title;
    };

    let buf = '', registered = false, runResult = null, lastCtx = 0;
    proc.stdout.on('data', (d) => {
      buf += redact(d.toString());
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let ev; try { ev = JSON.parse(line); } catch { post({ type: 'sys', text: line }); continue; }
        if (ev.session_id) { sessionId = ev.session_id; if (!registered) { registered = true; touchConv(0); } }
        const sub = !!ev.parent_tool_use_id;
        if (ev.type === 'assistant') {
          if (!sub && ev.message.usage) lastCtx = costGuard.contextTokens(ev.message.usage) || lastCtx;
          for (const c of ev.message.content || []) {
            if (c.type === 'text') post({ type: 'text', text: c.text, sub });
            else if (c.type === 'tool_use') {
              if (sub) subTools.add(c.id);
              const label = c.name === 'Agent' || c.name === 'Task' ? `Delegating to subagent: ${c.input.description || ''}` : c.name + ' ' + JSON.stringify(c.input).slice(0, 300);
              post({ type: 'tool', text: label, sub });
            }
          }
        } else if (ev.type === 'result' && !sub) {
          runResult = ev; // the CLI can emit more than one; the last carries the run's total
        } else for (const r of eventRows(ev, showEvents)) post({ type: r.type, text: r.text, sub });
      }
    });
    let errBuf = '';
    const errLines = (text) => { for (const r of stderrRows(redact(text), showEvents)) post(r); };
    proc.stderr.on('data', (d) => {
      errBuf += d.toString(); const cut = errBuf.lastIndexOf('\n');
      if (cut >= 0) { const whole = errBuf.slice(0, cut); errBuf = errBuf.slice(cut + 1); if (whole.trim()) errLines(whole); }
    });
    proc.on('close', () => {
      if (errBuf.trim()) errLines(errBuf); errBuf = '';
      proc = null; denyAll();
      for (const r of denialRows(runResult, showEvents)) post(r);
      if (runResult) {
        const cost = runResult.total_cost_usd || 0;
        spent += cost; touchConv(cost);
        post({ type: 'done', final: typeof runResult.result === 'string' ? runResult.result : '',
          text: `Done (${runResult.subtype}) · this run $${cost.toFixed(3)} · panel total $${spent.toFixed(3)}` });
        post({ type: 'sys', text: usageLine(runResult) });
        if (hitBudget(runResult, budget)) post({ type: 'sys', text: budgetLine(runResult, budget) });
        const list = convs(), c = list.find((x) => x.id === sessionId);
        if (c) {
          c.totals = costGuard.addRun(c.totals, runResult); c.lastAt = Date.now(); c.longCache = longCache;
          if (lastCtx) c.ctx = lastCtx;
          saveConvs(list);
          const nudge = c.nudged ? '' : costGuard.contextNudge(c.ctx || 0, Number(cfg().get('contextNudgeTokens', 100000)));
          if (nudge) { c.nudged = true; saveConvs(list); } // said once per conversation
          const extra = [costGuard.cacheLine(runResult, resumed, longCache), c.totals.runs > 1 ? costGuard.totalsLine(c.totals) : '', nudge].filter(Boolean);
          for (const t of extra) post({ type: 'sys', text: t });
        }
        sendGuard();
      }
      post({ type: 'busy', on: false });
    });
    proc.on('error', (e) => {
      proc = null; post({ type: 'busy', on: false });
      if (child.pid) post({ type: 'err', text: spawnErr(e) }); else giveBack(e); // no pid: it never started
    });
  });
  panel.onDidDispose(() => { closed = true; denyAll(); if (proc) proc.kill(); server.close(); try { fs.unlinkSync(mcpFile); } catch { /* never written */ } });
}

module.exports = { activate, deactivate() {} };
