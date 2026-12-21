// Files attached to a message: what is accepted, where pasted bytes are saved, how the prompt names
// them, and which reads they allow. Kept free of the editor API so it can be tested with plain node
// (test/attachments.test.js).
const fs = require('fs');
const os = require('os');
const path = require('path');

const MB = 1048576;
const MAX_FILES = 10;          // for one message
const IMAGE_LIMIT = 10 * MB;
const FILE_LIMIT = 30 * MB;    // PDFs, and text that is pasted or dropped (its bytes pass through the panel)
const BIG_TEXT = 256 * 1024;   // from this size the prompt says to search the file, not read all of it
const LINE_BREAK = /[\r\n\u0085\u2028\u2029]/; // the prompt lists one path to a line
const IMAGES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

// What a file is: 'image', 'pdf', 'bmp' (the panel converts it to PNG) or 'text'. Throws with a
// reason a person can act on. head is the start of the file; inPlace files are never copied, so
// text used in place has no size limit.
function check(name, size, head, inPlace) {
  const ext = path.extname(name).toLowerCase();
  const over = (limit) => { if (size > limit) throw new Error(`${name} is ${(size / MB).toFixed(1)} MB; the limit is ${limit / MB} MB.`); };
  if (LINE_BREAK.test(name)) throw new Error('A file name with a line break in it cannot be attached.');
  if (!size) throw new Error(`${name} is empty.`);
  if (IMAGES.has(ext)) { over(IMAGE_LIMIT); return 'image'; }
  if (ext === '.bmp') { over(FILE_LIMIT); return 'bmp'; }
  if (ext === '.pdf') { over(FILE_LIMIT); return 'pdf'; }
  const utf16 = head.length > 1 && ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff));
  if (!utf16 && head.includes(0)) throw new Error(`${name} is not a type Claude can read here. Attach an image, a PDF or a text file.`);
  if (!inPlace && size > FILE_LIMIT) throw new Error(`${name} is ${(size / MB).toFixed(1)} MB; pasted and dropped files stop at ${FILE_LIMIT / MB} MB. Use the paperclip, which has no limit for text files.`);
  return 'text';
}

// A file on disk, checked by its size and first 8 KB only: a log can be far too big to load.
function inspect(file) {
  const st = fs.statSync(file), name = path.basename(file);
  if (LINE_BREAK.test(file)) throw new Error('A file in a folder with a line break in its name cannot be attached.');
  if (!st.isFile()) throw new Error(`${name} is not a file.`);
  const head = Buffer.alloc(Math.min(st.size, 8192));
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
  return { name, path: file, size: st.size, kind: check(name, st.size, head, true) };
}

// Save pasted or dropped bytes under dir. The name keeps only safe characters and a file that is
// already there is never overwritten.
function save(dir, name, bytes) {
  const base = String(name || '').split(/[\\/]/).pop();
  const ext = path.extname(base).replace(/[^A-Za-z0-9.]/g, '').slice(0, 12);
  const stem = path.basename(base, path.extname(base)).replace(/[^\p{L}\p{N}_ -]/gu, '_').trim().slice(0, 60) || 'file';
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  fs.mkdirSync(dir, { recursive: true });
  for (let n = 1; ; n++) {
    // the stamp comes first, so a name Windows reserves (CON, NUL) is never the whole name
    const file = path.join(dir, `${stamp}${n > 1 ? '-' + n : ''} ${stem}${ext}`);
    try { fs.writeFileSync(file, bytes, { flag: 'wx' }); return file; }
    catch (e) { if (e.code !== 'EEXIST' || n > 999) throw e; }
  }
}

// Full means the same place wherever it is used. On Windows \x is on whichever drive is current, so a
// drive or a server is needed too.
const isFull = (p) => path.isAbsolute(p) && (process.platform !== 'win32' || path.parse(p).root.length > 2);

// A folder from the settings: a full path, or one under the home folder written with ~. Any other
// relative path is refused, because it would depend on where the editor was started. '' = not set.
function folder(value, setting) {
  const v = String(value || '').trim();
  if (!v) return '';
  const full = /^~(?=$|[\\/])/.test(v) ? path.join(os.homedir(), v.slice(1)) : v;
  if (!isFull(full)) throw new Error(`The setting ${setting} is "${v}". Use a full path, or one that starts with ~/ for your home folder.`);
  return path.resolve(full);
}

// The newest picture in a folder, or null.
function newestImage(dir) {
  let best = null;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const ext = path.extname(e.name).toLowerCase();
    if (!e.isFile() || !(IMAGES.has(ext) || ext === '.bmp')) continue;
    const file = path.join(dir, e.name);
    let at; try { at = fs.statSync(file).mtimeMs; } catch { continue; }
    if (!best || at > best.at) best = { file, at };
  }
  return best && best.file;
}

// The prompt names the files; Claude opens them itself.
const OPEN = '<attached_files>', CLOSE = '</attached_files>';
const HOW = 'The person attached these files to this message. Open each one with the Read tool before answering.';
const BIG = ' (large: search it with Grep and Read only the parts you need; in a log the newest lines are at the end)';
function withFiles(text, files) {
  if (!files.length) return text;
  const list = files.map((f) => '- ' + f.path + (f.kind === 'text' && f.size > BIG_TEXT ? BIG : ''));
  return (text ? text + '\n\n' : '') + [OPEN, HOW, ...list, CLOSE].join('\n');
}
// The other way round, for history and titles: what the person typed, and the names of the files.
function splitFiles(prompt) {
  const s = String(prompt), at = s.lastIndexOf(OPEN + '\n' + HOW + '\n');
  if (at < 0 || !s.trimEnd().endsWith('\n' + CLOSE)) return { text: s, names: [] };
  const names = s.slice(at).split('\n').filter((l) => l.startsWith('- '))
    .map((l) => l.slice(2)).map((l) => (l.endsWith(BIG) ? l.slice(0, -BIG.length) : l)).map((p) => p.split(/[\\/]/).pop());
  return { text: s.slice(0, at).trimEnd(), names };
}
const titleOf = (text, names) => (text.replace(/^ultracode:\s*/, '').replace(/\s+/g, ' ').trim() || names.join(', ')).slice(0, 60);

// Attaching a file lets Claude look at that one file: Read it, or Grep inside it. Nothing beside
// it, nothing above it, and no other tool. A relative path asks as usual: what it means depends on
// where the CLI's shell has moved to.
function isAttached(tool, input, paths) {
  const p = tool === 'Read' ? input && input.file_path : tool === 'Grep' ? input && input.path : null;
  if (typeof p !== 'string' || !isFull(p)) return false;
  const norm = (x) => { const r = path.resolve(x); return process.platform === 'win32' ? r.toLowerCase() : r; };
  return paths.some((x) => norm(x) === norm(p));
}

module.exports = { MAX_FILES, IMAGE_LIMIT, FILE_LIMIT, check, inspect, save, folder, newestImage, withFiles, splitFiles, titleOf, isAttached };
