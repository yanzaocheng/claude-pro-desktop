// 从 claude-pro 导入: what the command-line claude-pro keeps in ~/.claude-pro, copied into the desktop client's own data
// folder on the user's click. claude-pro's files are only read. What the desktop client already has is kept: a file of
// the same name is not overwritten, and settings are merged with the desktop's own values winning.
//
// Two parts, chosen separately:
//   config:   providers and their keys, the 7bit.fun login, the model menus, settings, the user's instructions
//             (CLAUDE.md), the system prompt, prompts, skills, sub-agents, each project's memory, workspaces, trust
//   sessions: the conversations (projects/<project>/<id>.jsonl and <id>.history.jsonl.gz), all of them or those
//             picked from listClaudeProSessions(); what is archived, input history
// Never: remote access, devices, peers, terminals, caches (sessions-index.json), the trash, ~/.claude-pro/secrets.
//
// A conversation imported before is brought up to date when claude-pro went on with it and the desktop client did
// not (its copy is still the start of claude-pro's file: both are only appended to). One the desktop client went on
// with is kept as it is.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { CONFIG_DIR } from '../config.js';
import { readJson, writeJson } from '../utils/jsonfile.js';
import { parseRecord, firstUserText } from '../core/session-reader.js';

export const claudeProDir = () => process.env.CLAUDE_PRO_IMPORT_FROM || path.join(os.homedir(), '.claude-pro');

const CONFIG_FILES = ['CLAUDE.md', 'system-prompt.md', 'picker-models.json'];
const CONFIG_DIRS = ['prompts', 'skills', 'agents'];
const PRIVATE = new Set(['providers.json', 'gateway.json']);

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

function sizeOf(p) {
  let total = 0, files = 0;
  const walk = (q) => {
    let st;
    try { st = fs.lstatSync(q); } catch { return; }
    if (st.isSymbolicLink()) return;
    if (st.isFile()) { total += st.size; files++; return; }
    if (st.isDirectory()) for (const n of fs.readdirSync(q)) walk(path.join(q, n));
  };
  walk(p);
  return { bytes: total, files };
}

// The files of a project folder that are a conversation: <id>.jsonl, and the history compaction moved out of it.
const SESSION = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jsonl|history\.jsonl\.gz)$/i;
const isSessionFile = (name) => SESSION.test(name);

function hashRange(file, bytes) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let pos = 0;
    while (pos < bytes) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, bytes - pos), pos);
      if (!n) break;
      h.update(buf.subarray(0, n));
      pos += n;
    }
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

// Copies one file of a conversation: 'copied' when new here, 'updated' when ours was the start of theirs (claude-pro
// went on with it, we did not), else null (the same, or ours went on with it: kept).
function copySessionFile(from, to) {
  const src = fs.statSync(from);
  let dst = null;
  try { dst = fs.statSync(to); } catch { /* not here */ }
  if (dst && (dst.size >= src.size || hashRange(to, dst.size) !== hashRange(from, dst.size))) return null;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const tmp = `${to}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.copyFileSync(from, tmp, fs.constants.COPYFILE_EXCL);
    fs.utimesSync(tmp, src.atime, src.mtime); // the conversation keeps its date
    fs.renameSync(tmp, to);
  } finally { fs.rmSync(tmp, { force: true }); }
  return dst ? 'updated' : 'copied';
}

// What a conversation is about, from claude-pro's index when it is current, else from the start of the file. Only
// read: listProject() of core/session-index.js would write the index back into claude-pro's folder.
function summarize(file, indexed, st) {
  const fresh = indexed && indexed.size === st.size;
  let cwd = fresh ? indexed.cwd : null, title = fresh ? (indexed.name || indexed.topic || indexed.firstPrompt || indexed.prompt) : null;
  let count = fresh ? indexed.count : null;
  if (!cwd || !title) {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, 512 * 1024));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const lines = buf.subarray(0, n).toString('utf8').split('\n');
      if (n < st.size) lines.pop(); // the last one may be cut
      let name = null, topic = null, firstPrompt = null, prompt = null;
      for (const line of lines) {
        const e = parseRecord(line);
        if (!e) continue;
        if (e.type === 'meta') {
          if (typeof e.cwd === 'string') cwd ||= e.cwd;
          if (typeof e.name === 'string') name = e.name;
          if (typeof e.topic === 'string') topic = e.topic;
          if (typeof e.firstPrompt === 'string') firstPrompt ||= e.firstPrompt;
        } else if (e.type === 'message' && !prompt && e.message?.role === 'user') prompt = firstUserText(e.message);
        else if (e.type === 'reset' && !prompt) for (const m of e.messages || []) if (m?.role === 'user' && (prompt = firstUserText(m))) break;
      }
      title ||= name || topic || firstPrompt || prompt;
    } finally { fs.closeSync(fd); }
  }
  return { cwd: cwd || null, title: String(title || '（没有标题）').replace(/\s+/g, ' ').trim().slice(0, 160), count };
}

// claude-pro's conversations, newest first, for the page to pick from.
export function listClaudeProSessions() {
  const projects = path.join(claudeProDir(), 'projects');
  if (!isDir(projects)) return [];
  const out = [];
  for (const dir of fs.readdirSync(projects)) {
    const here = path.join(projects, dir);
    if (!isDir(here)) continue;
    let index = {};
    try { index = JSON.parse(fs.readFileSync(path.join(here, 'sessions-index.json'), 'utf8'))?.files || {}; } catch { /* none */ }
    for (const name of fs.readdirSync(here)) {
      const m = SESSION.exec(name);
      if (!m || m[2] !== 'jsonl') continue;
      const file = path.join(here, name);
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      if (!st.isFile() || !st.size) continue;
      let s;
      try { s = summarize(file, index[name], st); } catch { continue; }
      let history = 0;
      try { history = fs.statSync(path.join(here, `${m[1]}.history.jsonl.gz`)).size; } catch { /* none */ }
      const mine = path.join(CONFIG_DIR, 'projects', dir, name);
      let state = 'new';
      try {
        const ours = fs.statSync(mine);
        state = ours.size === st.size ? 'imported' : ours.size < st.size ? 'behind' : 'continued';
      } catch { /* not imported */ }
      out.push({ id: m[1], dir, cwd: s.cwd, title: s.title, count: s.count, bytes: st.size + history, mtime: st.mtimeMs, state });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// The conversations picked ([{dir, id}]): copied, or brought up to date. Returns {copied, updated, kept}.
export function importSessions(picked) {
  const projects = path.join(claudeProDir(), 'projects');
  const done = { copied: 0, updated: 0, kept: 0 };
  for (const { dir, id } of Array.isArray(picked) ? picked.slice(0, 2000) : []) {
    // names only: nothing outside the two folders can be named
    if (typeof dir !== 'string' || typeof id !== 'string' || !/^[^\\/:*?"<>|]+$/.test(dir) || dir === '.' || dir === '..') continue;
    if (!SESSION.test(`${id}.jsonl`)) continue;
    const from = path.join(projects, dir, `${id}.jsonl`);
    if (!isFile(from)) continue;
    const what = copySessionFile(from, path.join(CONFIG_DIR, 'projects', dir, `${id}.jsonl`));
    const hist = path.join(projects, dir, `${id}.history.jsonl.gz`);
    if (what && isFile(hist)) copySessionFile(hist, path.join(CONFIG_DIR, 'projects', dir, `${id}.history.jsonl.gz`));
    if (what === 'copied') done.copied++;
    else if (what === 'updated') done.updated++;
    else done.kept++;
  }
  return done;
}

// Copies `from` into `to`, leaving what is already there: returns how many files were copied.
function copyMissing(from, to, { filter = () => true } = {}) {
  let copied = 0;
  const walk = (src, dst) => {
    let st;
    try { st = fs.lstatSync(src); } catch { return; }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      for (const n of fs.readdirSync(src)) walk(path.join(src, n), path.join(dst, n));
      return;
    }
    if (!st.isFile() || !filter(src) || fs.existsSync(dst)) return;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
    fs.utimesSync(dst, st.atime, st.mtime); // the conversations keep their dates
    copied++;
  };
  walk(from, to);
  return copied;
}

// What there is to import, for the page to show before anything is copied.
export function importPreview() {
  const src = claudeProDir();
  if (!isDir(src)) return { found: false, dir: src };
  const providers = readJson(path.join(src, 'providers.json'), {}) || {};
  const gateway = readJson(path.join(src, 'gateway.json'), null);
  const projects = path.join(src, 'projects');
  let sessions = 0, sessionBytes = 0, memories = 0;
  if (isDir(projects)) {
    for (const p of fs.readdirSync(projects)) {
      const dir = path.join(projects, p);
      if (!isDir(dir)) continue;
      for (const n of fs.readdirSync(dir)) {
        const f = path.join(dir, n);
        if (n === 'memory' && isDir(f)) memories++;
        else if (isFile(f) && isSessionFile(n)) {
          if (n.endsWith('.jsonl')) sessions++;
          try { sessionBytes += fs.statSync(f).size; } catch { /* gone */ }
        }
      }
    }
  }
  const count = (d) => (isDir(path.join(src, d)) ? fs.readdirSync(path.join(src, d)).length : 0);
  return {
    found: true,
    dir: src,
    config: {
      providers: Object.keys(providers).filter((k) => providers[k] && typeof providers[k] === 'object'),
      gateway: Boolean(gateway?.apiKey || gateway?.key || gateway?.token),
      instructions: isFile(path.join(src, 'CLAUDE.md')),
      prompts: count('prompts'),
      skills: count('skills'),
      agents: count('agents'),
      memories,
    },
    sessions: { count: sessions, bytes: sessionBytes },
  };
}

// Copies what was chosen; returns what was done. Nothing of the desktop client's own is overwritten.
export function importFromClaudePro({ config = true, sessions = false } = {}) {
  const src = claudeProDir();
  if (!isDir(src)) throw new Error(`没有找到 claude-pro 的数据目录：${src}`);
  if (path.resolve(src) === path.resolve(CONFIG_DIR)) throw new Error('数据目录就是 claude-pro 自己的，不需要导入');
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const done = { providers: [], files: 0, sessions: 0, settings: [], workspaces: 0 };

  if (config) {
    // providers: those the desktop client has not got (same name: ours is kept)
    const theirs = readJson(path.join(src, 'providers.json'), {}) || {};
    const oursFile = path.join(CONFIG_DIR, 'providers.json');
    const ours = readJson(oursFile, {}) || {};
    for (const [id, p] of Object.entries(theirs)) {
      if (!p || typeof p !== 'object' || ours[id]) continue;
      ours[id] = p;
      done.providers.push(id);
    }
    if (done.providers.length) writeJson(oursFile, ours, { pretty: true, mode: 0o600 });
    // the 7bit.fun login
    const gw = path.join(src, 'gateway.json'), myGw = path.join(CONFIG_DIR, 'gateway.json');
    if (isFile(gw) && !fs.existsSync(myGw)) {
      writeJson(myGw, readJson(gw, {}), { pretty: true, mode: 0o600 });
      done.providers.push('7bit');
      done.files++;
    }
    // settings: what the desktop client has not set (its own values win); not claude-pro's terminal-only keys
    const theirSettings = readJson(path.join(src, 'settings.json'), {}) || {};
    const mineFile = path.join(CONFIG_DIR, 'settings.json');
    const mine = readJson(mineFile, {}) || {};
    let changed = false;
    for (const [k, v] of Object.entries(theirSettings)) {
      if (['statusLine', 'theme', 'outputStyle', 'webRemote'].includes(k)) continue;
      if (k === 'env' && v && typeof v === 'object') {
        const env = { ...(mine.env || {}) };
        for (const [ek, ev] of Object.entries(v)) if (!(ek in env)) { env[ek] = ev; changed = true; }
        mine.env = env;
        continue;
      }
      if (k === 'remembered' && v && typeof v === 'object') {
        mine.remembered = { ...v, ...(mine.remembered || {}) };
        changed = true;
        continue;
      }
      if (!(k in mine)) { mine[k] = v; done.settings.push(k); changed = true; }
    }
    if (changed) writeJson(mineFile, mine, { pretty: true, mode: 0o600 });
    for (const f of CONFIG_FILES) {
      const from = path.join(src, f), to = path.join(CONFIG_DIR, f);
      if (isFile(from) && !fs.existsSync(to)) { fs.copyFileSync(from, to); done.files++; }
    }
    for (const d of CONFIG_DIRS) done.files += copyMissing(path.join(src, d), path.join(CONFIG_DIR, d));
    // each project's memory (projects/<project>/memory/)
    const projects = path.join(src, 'projects');
    if (isDir(projects)) {
      for (const p of fs.readdirSync(projects)) {
        const mem = path.join(projects, p, 'memory');
        if (isDir(mem)) done.files += copyMissing(mem, path.join(CONFIG_DIR, 'projects', p, 'memory'));
      }
    }
    // the workspaces in the sidebar, and which projects are trusted
    const ws = readJson(path.join(src, 'workspaces.json'), null);
    if (Array.isArray(ws?.dirs) && ws.dirs.length) {
      const myWsFile = path.join(CONFIG_DIR, 'workspaces.json');
      const myWs = readJson(myWsFile, { dirs: [] }) || { dirs: [] };
      const have = new Set((myWs.dirs || []).map((d) => String(d).toLowerCase()));
      for (const d of ws.dirs) if (!have.has(String(d).toLowerCase())) { (myWs.dirs ||= []).push(d); done.workspaces++; }
      if (done.workspaces) writeJson(myWsFile, myWs, { pretty: true });
    }
    const trust = readJson(path.join(src, 'trusted-projects.json'), null);
    if (trust && typeof trust === 'object') {
      const myTrustFile = path.join(CONFIG_DIR, 'trusted-projects.json');
      const myTrust = readJson(myTrustFile, null);
      if (!myTrust) writeJson(myTrustFile, trust, { pretty: true, mode: 0o600 });
    }
  }

  if (sessions) {
    const projects = path.join(src, 'projects');
    if (isDir(projects)) {
      for (const p of fs.readdirSync(projects)) {
        const dir = path.join(projects, p);
        if (!isDir(dir)) continue;
        const ids = fs.readdirSync(dir).map((n) => SESSION.exec(n)).filter((m) => m && m[2] === 'jsonl').map((m) => ({ dir: p, id: m[1] }));
        const r = importSessions(ids);
        done.sessions += r.copied;
        done.updated = (done.updated || 0) + r.updated;
      }
    }
    // which conversations were archived, and what was typed (the message box's history)
    const arch = readJson(path.join(src, 'archived.json'), null), myArchFile = path.join(CONFIG_DIR, 'archived.json');
    if (arch && !fs.existsSync(myArchFile)) writeJson(myArchFile, arch, { pretty: true });
    const hist = path.join(src, 'history.jsonl'), myHist = path.join(CONFIG_DIR, 'history.jsonl');
    if (isFile(hist) && !fs.existsSync(myHist)) fs.copyFileSync(hist, myHist);
  }
  return done;
}

export function describePreview(p) {
  if (!p.found) return null;
  return { ...p, sessions: { ...p.sessions, size: sizeLabel(p.sessions.bytes) } };
}

export function sizeLabel(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(0)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

export { sizeOf, PRIVATE };
