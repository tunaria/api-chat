// API Chat: a panel that runs the Claude CLI in print mode, billed to an API key kept in the
// editor's SecretStorage. Every permission request (from the main agent or any subagent it
// delegates to) is routed to the panel through permission-mcp.js for the person to answer.
const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');

const KEY = 'apiChat.anthropicKey';
const PREFS = 'apiChat.prefs';
const CONVS = 'apiChat.conversations';
const CTX = 'apiChat.context'; // { [folderPath]: text }
const READ_TOOLS = ['Read', 'Glob', 'Grep', 'LS', 'TodoWrite'];
const SHELL = new Set(['Bash', 'PowerShell']);
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
// true when p resolves inside one of roots (case-insensitive on Windows, no ".." escapes)
function insideRoots(p, roots) {
  const norm = (x) => { const r = path.resolve(x); return process.platform === 'win32' ? r.toLowerCase() : r; };
  const t = norm(p);
  return roots.some((r) => { const b = norm(r); return t === b || t.startsWith(b.endsWith(path.sep) ? b : b + path.sep); });
}
const CHAIN = /[;&|<>`(){}$@]/;
const LAUNCHERS = new Set(['bash','sh','zsh','cmd','cmd.exe','powershell','powershell.exe','pwsh','pwsh.exe','node','python','python3','py','perl','ruby','iex','invoke-expression','env','xargs','sudo','start','start-process','wsl','git-bash']);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const MODES = new Set(['default', 'acceptEdits', 'plan']);
const MODELS = new Set(['claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
const FALLBACK_MODEL = 'claude-sonnet-5-5';
const NEEDS_FALLBACK = new Set(['claude-opus-5-5', 'claude-fable-5-1']); // big models can be overloaded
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
const cfg = () => vscode.workspace.getConfiguration('apiChat');
const redactor = (key) => (t) => (key ? String(t).split(key).join('[redacted]') : String(t));
// CLI project folder name for a working folder (~/.claude/projects/<slug>)
const slugOf = (cwd) => String(cwd || '').replace(/[^A-Za-z0-9]/g, '-');

function findClaude() {
  const custom = String(cfg().get('claudePath') || '').trim();
  if (custom) return custom;
  const roots = ['.antigravity-ide', '.vscode', '.vscode-insiders', '.cursor'].map((d) => path.join(os.homedir(), d, 'extensions'));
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

function activate(ctx) {
  ctx.subscriptions.push(
    vscode.commands.registerCommand('apiChat.setKey', () => getKey(ctx, true)),
    vscode.commands.registerCommand('apiChat.clearKey', async () => { await ctx.secrets.delete(KEY); vscode.window.showInformationMessage('API Chat key cleared.'); }),
    vscode.commands.registerCommand('apiChat.open', () => openPanel(ctx)),
  );
}

// A shell command is "simple" when it has no chaining, piping, redirection or substitution,
// and is a single line. Only simple commands can be approved by prefix.
const simpleWords = (cmd) => {
  if (typeof cmd !== 'string' || CHAIN.test(cmd) || /[\r\n]/.test(cmd.trim())) return null;
  const w = cmd.trim().split(/\s+/).filter(Boolean);
  return w.length ? w : null;
};
const shellPrefix = (cmd) => {
  const w = simpleWords(cmd);
  if (!w || w.length < 2 || LAUNCHERS.has(w[0].toLowerCase())) return null;
  return w.slice(0, 2).join(' ');
};
const prefixMatches = (cmd, prefix) => { const w = simpleWords(cmd); const p = String(prefix || '').split(' '); return !!w && p.length >= 2 && !LAUNCHERS.has(p[0].toLowerCase()) && prefix.split(' ').every((x, i) => w[i] === x); };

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
    if (!e.message || (e.type !== 'user' && e.type !== 'assistant')) continue;
    const sub = !!e.isSidechain;
    const c = e.message.content;
    if (e.type === 'user') {
      if (typeof c === 'string') out.push({ type: 'you', text: c, sub });
      else if (Array.isArray(c)) for (const p of c) if (p.type === 'text') out.push({ type: 'you', text: p.text, sub });
    } else if (Array.isArray(c)) {
      for (const p of c) {
        if (p.type === 'text') out.push({ type: 'text', text: p.text, sub });
        else if (p.type === 'tool_use') out.push({ type: 'tool', text: p.name, sub });
      }
    }
  }
  return out;
}

function openPanel(ctx) {
  const g = ctx.globalState;
  const panel = vscode.window.createWebviewPanel('apiChat', 'API Chat', vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true });
  const nonce = crypto.randomBytes(16).toString('base64');
  panel.webview.html = fs.readFileSync(path.join(ctx.extensionPath, 'media', 'chat.html'), 'utf8')
    .split('{{CSP_SOURCE}}').join(panel.webview.cspSource).split('{{NONCE}}').join(nonce);
  const ws = vscode.workspace.workspaceFolders;
  let sessionId = null, proc = null, spent = 0;
  const post = (m) => panel.webview.postMessage(m);

  const convs = () => g.get(CONVS, []);
  const saveConvs = (list) => g.update(CONVS, list);
  const sendConvs = () => post({ type: 'convs', list: convs().slice().sort((a, b) => b.updated - a.updated), current: sessionId });
  const ctxFor = (cwd) => (g.get(CTX, {})[cwd] || '');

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
          if (!title && ev.type === 'user' && ev.message) {
            const c = ev.message.content;
            const t = typeof c === 'string' ? c : Array.isArray(c) ? (c.find((x) => x.type === 'text') || {}).text : '';
            if (t) title = t.replace(/^ultracode:\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 60);
          }
          if (cwd && title && model) break;
        }
        if (title) found.push({ id, title, cwd, model, updated: st.mtimeMs, cost: 0 });
      }
    }
    if (found.length) saveConvs(convs().concat(found));
  }
  importTranscripts();

  const prefs = Object.assign({ model: String(cfg().get('defaultModel', 'claude-sonnet-5-5')),
    advisor: cfg().get('advisor', true) !== false, advisorModel: String(cfg().get('advisorModel', 'claude-opus-5-5')), effort: 'high', mode: 'default', autoReads: true, ultracode: false,
    cwd: ws ? ws[0].uri.fsPath : os.homedir(), extraDirs: '' }, g.get(PREFS, {}));
  const sendInit = () => { post({ type: 'init', prefs: Object.assign({}, prefs, g.get(PREFS, {})), context: ctxFor(Object.assign({}, prefs, g.get(PREFS, {})).cwd) }); sendConvs(); };
  sendInit();

  // Permission bridge: permission-mcp.js POSTs here; the answer comes from the panel's buttons.
  const token = crypto.randomBytes(24).toString('hex');
  const pending = new Map();
  let run = { mode: 'default', autoReads: false, roots: [] }; // settings of the run in progress
  const alwaysAllow = new Set();   // non-shell tool names approved for this conversation
  let prefixes = new Set();        // shell command prefixes approved for this conversation
  const subTools = new Set(); // tool_use ids issued inside a subagent
  const sendAllows = () => post({ type: 'allows', tools: [...alwaysAllow], prefixes: [...prefixes] });
  const persistPrefixes = () => {
    if (!sessionId) return;
    const list = convs(); const c = list.find((x) => x.id === sessionId);
    if (c) { c.prefixes = [...prefixes]; saveConvs(list); }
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
      if (!isShell && alwaysAllow.has(a.tool_name)) return reply('allow');
      // honor the panel's own settings when the CLI still asks (e.g. a path outside its folders)
      const fp = a.input && (a.input.file_path || a.input.notebook_path || a.input.path);
      // reads are auto-allowed only inside the working and extra folders (no path = the working folder)
      const inRoots = (x) => x === undefined || x === '' || (typeof x === 'string' && insideRoots(path.resolve(run.roots[0] || '', x), run.roots));
      if (run.autoReads && READ_TOOLS.includes(a.tool_name) && (a.tool_name === 'TodoWrite' || inRoots(fp))) return reply('allow');
      if (run.mode === 'acceptEdits' && EDIT_TOOLS.has(a.tool_name) && typeof fp === 'string' && insideRoots(fp, run.roots)) return reply('allow');
      if (isShell) for (const p of prefixes) if (prefixMatches(cmd, p)) return reply('allow');
      const prefix = isShell ? shellPrefix(cmd) : null;
      const id = crypto.randomBytes(8).toString('hex');
      pending.set(id, (decision) => {
        if (decision === 'always' && !isShell && !NO_ALWAYS.has(a.tool_name)) { alwaysAllow.add(a.tool_name); sendAllows(); }
        if (decision === 'prefix' && prefix) { prefixes.add(prefix); persistPrefixes(); sendAllows(); }
        reply(decision === 'deny' ? 'deny' : 'allow');
      });
      post({ type: 'ask', id, tool: a.tool_name, shell: isShell, prefix, always: !isShell && !NO_ALWAYS.has(a.tool_name), sub: subTools.has(a.tool_use_id), input: JSON.stringify(a.input, null, 2).slice(0, 4000) });
    });
  });
  server.listen(0, '127.0.0.1');

  // one permission config per panel: it carries this panel's port and token
  const mcpFile = path.join(ctx.globalStorageUri.fsPath, 'mcp-' + crypto.randomBytes(6).toString('hex') + '.json');
  fs.mkdirSync(path.dirname(mcpFile), { recursive: true });

  const denyAll = () => { for (const f of pending.values()) f('deny'); pending.clear(); };
  const resetConv = () => { sessionId = null; panel.title = 'API Chat'; alwaysAllow.clear(); prefixes = new Set(); subTools.clear(); sendAllows(); };
  const busyMsg = () => post({ type: 'sys', text: 'Still running; press Stop first.' });

  panel.webview.onDidReceiveMessage(async (m) => {
    if (m.type === 'answer') { const f = pending.get(m.id); if (f) { pending.delete(m.id); f(m.decision); } return; }
    if (m.type === 'ready') { sendInit(); sendAllows(); return; }
    if (m.type === 'removeAllow') {
      if (m.tool) alwaysAllow.delete(m.tool);
      if (m.prefix) { prefixes.delete(m.prefix); persistPrefixes(); }
      sendAllows(); return;
    }
    if (m.type === 'stop') { denyAll(); if (proc) proc.kill(); return; }
    if (m.type === 'prefs') { await g.update(PREFS, Object.assign({}, g.get(PREFS, {}), m.prefs)); return; }
    if (m.type === 'getContext') { post({ type: 'context', text: ctxFor(m.cwd) }); return; }
    if (m.type === 'setContext') {
      const all = Object.assign({}, g.get(CTX, {}));
      if (m.text && m.text.trim()) all[m.cwd] = m.text; else delete all[m.cwd];
      await g.update(CTX, all); return;
    }
    if (m.type === 'new') { if (proc) return busyMsg(); resetConv(); post({ type: 'clear' }); post({ type: 'sys', text: 'New conversation.' }); sendConvs(); return; }
    if (m.type === 'pick') {
      if (proc) return busyMsg();
      const c = convs().find((x) => x.id === m.id); if (!c) return;
      resetConv(); sessionId = c.id; prefixes = new Set(c.prefixes || []); sendAllows();
      post({ type: 'clear' });
      const f = findTranscript(c.cwd, c.id);
      if (!f) post({ type: 'sys', text: 'Transcript not found; the conversation will still resume.' });
      else for (const h of readHistory(f)) post(h);
      panel.title = 'API Chat: ' + c.title; post({ type: 'resumed', cwd: c.cwd, model: c.model, context: ctxFor(c.cwd) });
      post({ type: 'sys', text: `Resuming "${c.title}"` + (c.cost ? ` · spent so far $${c.cost.toFixed(3)}` : '') });
      sendConvs(); return;
    }
    if (m.type === 'delete') {
      if (proc && m.id === sessionId) return busyMsg();
      await saveConvs(convs().filter((x) => x.id !== m.id));
      if (m.id === sessionId) { resetConv(); post({ type: 'clear' }); }
      sendConvs(); return;
    }
    if (m.type !== 'send') return;
    if (proc) { busyMsg(); return; }
    const key = await getKey(ctx, false);
    if (!key) { post({ type: 'sys', text: 'No API key set.' }); return; }

    fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { apichat: {
      command: process.execPath,
      args: [path.join(ctx.extensionPath, 'permission-mcp.js')],
      env: { ELECTRON_RUN_AS_NODE: '1', API_CHAT_PORT: String(server.address().port), API_CHAT_TOKEN: token },
    } } }));

    const mode = MODES.has(m.mode) ? m.mode : 'default';
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', m.model, '--permission-mode', mode,
      '--mcp-config', mcpFile, '--permission-prompt-tool', 'mcp__apichat__approve'];
    if (EFFORTS.has(m.effort)) args.push('--effort', m.effort);
    if (NEEDS_FALLBACK.has(m.model)) args.push('--fallback-model', FALLBACK_MODEL);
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
    // wait for background tasks (subagents, long commands) up to apiChat.backgroundWaitCeilingMs;
    // the default 0 means however long they take, so print mode doesn't exit and stop the run partway
    const ceiling = Number(cfg().get('backgroundWaitCeilingMs', 0));
    const env = { ...process.env, ANTHROPIC_API_KEY: key,
      CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(Number.isFinite(ceiling) && ceiling > 0 ? Math.floor(ceiling) : 0) };
    const redact = redactor(key);
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    const firstPrompt = m.text, runCwd = m.cwd, runModel = m.model;
    run = { mode, autoReads: !!m.autoReads,
      roots: [m.cwd, ...String(m.extraDirs || '').split(';').map((x) => x.trim()).filter(Boolean)] };
    const exe = findClaude();
    const spawnErr = (e) => (e && e.code === 'ENOENT'
      ? `Claude CLI not found (${exe}). Install the Claude Code extension or the claude CLI, or set apiChat.claudePath to the claude executable.`
      : redact(e));
    try { proc = cp.spawn(exe, args, { cwd: runCwd, env, windowsHide: true }); }
    catch (e) { proc = null; post({ type: 'err', text: spawnErr(e) }); return; }
    proc.stdin.on('error', () => {}); // ENOENT also surfaces here; reported by proc 'error'
    proc.stdin.end(m.ultracode ? 'ultracode: ' + m.text : m.text);
    post({ type: 'busy', on: true });

    const touchConv = (cost) => {
      if (!sessionId) return;
      const list = convs(); let c = list.find((x) => x.id === sessionId);
      if (!c) { c = { id: sessionId, title: firstPrompt.replace(/\s+/g, ' ').trim().slice(0, 60), cwd: runCwd, model: runModel, updated: Date.now(), cost: 0 }; list.push(c); }
      c.updated = Date.now(); c.model = runModel; c.cost = (c.cost || 0) + (cost || 0); c.prefixes = [...prefixes];
      saveConvs(list); sendConvs(); panel.title = 'API Chat: ' + c.title;
    };

    let buf = '', registered = false, runResult = null;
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
        }
      }
    });
    proc.stderr.on('data', (d) => post({ type: 'err', text: redact(d.toString()) }));
    proc.on('close', () => {
      proc = null; denyAll();
      if (runResult) {
        const cost = runResult.total_cost_usd || 0;
        spent += cost; touchConv(cost);
        post({ type: 'done', final: typeof runResult.result === 'string' ? runResult.result : '',
          text: `Done (${runResult.subtype}) · this run $${cost.toFixed(3)} · panel total $${spent.toFixed(3)}` });
        post({ type: 'sys', text: usageLine(runResult) });
      }
      post({ type: 'busy', on: false });
    });
    proc.on('error', (e) => { proc = null; post({ type: 'err', text: spawnErr(e) }); post({ type: 'busy', on: false }); });
  });
  panel.onDidDispose(() => { denyAll(); if (proc) proc.kill(); server.close(); try { fs.unlinkSync(mcpFile); } catch { /* never written */ } });
}

module.exports = { activate, deactivate() {} };
