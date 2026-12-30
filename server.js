import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createThreadLifecycle } from './thread-lifecycle.js';
import { describeClaudeFailure, parseClaudeResponse } from './claude-errors.js';
import { createLiveReload } from './live-reload.js';
import { createIntegrations } from './integrations.js';
import { buildQuery, createGmail } from './gmail.js';
import { createGmailImap } from './gmail-imap.js';
import { buildPrompt, collectCases, mergeCases, nextToProcess, parseResult } from './cases.js';
import { CONFIG_DIR, loadConfig, publicConfig } from './config.js';
import { createSettings } from './settings.js';
import { createMirror } from './mirror.js';
import { createClockify } from './clockify.js';
import { createTimelog } from './timelog.js';
import { buildSuggestions } from './suggest.js';
import { createNotifier } from './notify.js';
import { buildMetrics, rangeFor } from './metrics.js';
import { buildTrends, dayStr, weeksFor } from './trends.js';
import { buildSummary, scriptSections, toMarkdown, toScript, windowFor } from './summary.js';
import { readSecret } from './secrets.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4317);
const HOME = os.homedir();
const PROJECTS_DIR = path.join(HOME, '.claude', 'projects');
const CONFIG = loadConfig();
const REPOS_DIR = CONFIG.reposDir;
const ORG = CONFIG.github.org;
const DATA_DIR = path.join(ROOT, 'data');
const GH = process.env.GH_BIN || 'gh';
const liveReload = createLiveReload({ directory: path.join(ROOT, 'public'), enabled: process.env.LIVE_RELOAD !== '0' });
const BOOT_AT = Date.now();
const SERVICE_LABEL = `local.devtower.${PORT}`;
const MAX_THREADS = 1500;
const DAY_MS = 86_400_000;
const REFRESH_MS = 5 * 60_000;
// DEVTOWER_KEYCHAIN=0 disables direct APIs (tests): Slack/Jira fall back to Claude
// providers.<name>.enabled (Config → Integraciones) is read per call: toggling needs no restart
const providerOn = (name) => Boolean(loadConfig().providers?.[name]?.enabled);
const gated = (name, read) => (name === 'clockify' && !providerOn('clockify') ? null : read(name));
const clockify = createClockify({ readSecret: process.env.DEVTOWER_KEYCHAIN === '0' ? async () => null : (name) => gated(name, readSecret), ticketPattern: CONFIG.jira.ticketPattern });
// hours come from Clockify when that integration is on, otherwise from devtower's own log
const timelog = createTimelog({ file: path.join(CONFIG_DIR, 'timelog.json'), ticketPattern: CONFIG.jira.ticketPattern });
const timeSource = () => (providerOn('clockify') ? clockify : timelog);
const notifier = createNotifier({ readJson: (...a) => readJsonFile(...a), writeJson: (...a) => writeJsonFile(...a), prefs: () => CONFIG.notify,
  appUrl: `http://localhost:${PORT}` });
const settings = createSettings({ loadConfig, forget: () => { direct.forget(); clockify.forget(); mirrorClient?.api.forget(); }, gh: process.env.GH_BIN || 'gh' });
// config changes need a fresh process: under launchd (autostart) a non-zero exit is relaunched
const UNDER_LAUNCHD = String(process.env.XPC_SERVICE_NAME || '').startsWith('local.devtower');
const restartSoon = () => { if (UNDER_LAUNCHD) setTimeout(() => process.exit(75), 300); return UNDER_LAUNCHD ? 'auto' : 'manual'; };
const noKeychain = process.env.DEVTOWER_KEYCHAIN === '0' ? { readSecret: async () => null } : {};
const mailQuery = () => buildQuery(loadConfig().gmail);
const gmail = createGmail({ ...noKeychain, query: mailQuery }); // Google OAuth
const gmailImap = createGmailImap({ ...noKeychain, query: mailQuery }); // app password
// IMAP wins when set up (simplest login); OAuth otherwise
const pickMail = async () => ((await gmailImap.status()).linked ? gmailImap : gmail);
const mail = { status: async () => (await pickMail()).status(), pending: async () => (await pickMail()).pending(), threadText: async (...a) => (await pickMail()).threadText(...a) };
// Mirror (read-only tracker) replaces Jira for Tareas when ticked; rebuilt if the site or name changes
let mirrorClient = null;
const mirror = () => {
  const c = loadConfig();
  const key = `${c.mirror.site}|${c.mirror.issueUrl}|${c.user.name}`;
  if (mirrorClient?.key !== key) mirrorClient = { key, api: createMirror({ site: c.mirror.site, issueUrl: c.mirror.issueUrl, userName: c.user.name }) };
  return mirrorClient.api;
};
// every enabled tracker contributes tasks; each task remembers its own (item.provider) and operations go to it
const trackersOn = () => ['mirror', 'jira'].filter(providerOn);
const TRACKER_NAME = { mirror: 'Mirror', jira: 'Jira' };
const direct = createIntegrations({ jiraSite: CONFIG.jira.site, jiraEmail: CONFIG.jira.email, enabled: providerOn,
  ...(process.env.DEVTOWER_KEYCHAIN === '0' ? { readSecret: async () => null } : {}) });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const json = (res, data, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
};

const readBody = (req, limit = 2_000_000) =>
  new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > limit) reject(new Error('body too large'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
  });

const cleanEnv = () => {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) delete env[k];
  env.PATH = `/opt/homebrew/bin:/usr/local/bin:${env.PATH || ''}`;
  return env;
};

const readJsonFile = async (name, fallback) => {
  try {
    return JSON.parse(await fsp.readFile(path.join(DATA_DIR, name), 'utf8'));
  } catch {
    return fallback;
  }
};
const writeJsonFile = async (name, data) => {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  // tmp + rename: a concurrent read never sees a truncated file
  const tmp = path.join(DATA_DIR, `.${name}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2));
  await fsp.rename(tmp, path.join(DATA_DIR, name));
};

// Cached tasks carry the tracker they came from. Tasks of a tracker that is switched off are ignored (never
// mixed in or linked to); a cache written before per-task tags belongs to the tracker recorded in `provider`.
const readJiraCache = async (fallback) => {
  const cache = await readJsonFile('jira.json', fallback);
  const on = new Set(trackersOn());
  if (!on.size) return fallback;
  const owner = (i) => i.provider || cache.provider || 'jira';
  const keep = (list = []) => list.filter((i) => on.has(owner(i))).map((i) => ({ ...i, provider: owner(i) }));
  return { ...cache, items: keep(cache.items), board: on.has('jira') ? cache.board : null,
    ...(cache.next ? { next: { ...cache.next, items: keep(cache.next.items) } } : {}) };
};
const writeJiraCache = (data) => writeJsonFile('jira.json', data);
// the tracker that owns a task: its cached tag, else the first enabled one (a key seen only in a thread or PR)
const providerOf = async (key) => {
  const cache = await readJiraCache({ items: [] });
  const hit = [...cache.items, ...(cache.next?.items || [])].find((i) => i.key === key);
  return hit?.provider || trackersOn()[0] || null;
};

// ---------------------------------------------------------------- threads

const META_VERSION = 2;
const metaCache = new Map();
const hayCache = new Map();
const INDEX_FILE = path.join(DATA_DIR, 'index.json');
try {
  const saved = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
  for (const [p, e] of Object.entries(saved)) {
    metaCache.set(p, e.meta);
    hayCache.set(e.meta.id, e.hay);
  }
} catch {
  /* first run */
}
let indexDirty = false;
let indexWrite = Promise.resolve();
const saveIndex = () => {
  indexWrite = indexWrite.catch(() => {}).then(async () => {
    if (!indexDirty) return;
    indexDirty = false;
    const out = {};
    for (const [p, meta] of metaCache) out[p] = { meta, hay: hayCache.get(meta.id) };
    try {
      await fsp.mkdir(DATA_DIR, { recursive: true });
      await fsp.writeFile(`${INDEX_FILE}.tmp`, JSON.stringify(out));
      await fsp.rename(`${INDEX_FILE}.tmp`, INDEX_FILE);
    } catch (error) {
      indexDirty = true;
      throw error;
    }
  });
  return indexWrite;
};
const mapPool = async (items, size, fn) => {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i]);
      await new Promise((r) => setImmediate(r));
    }
  }));
  return out;
};
const PR_URL_RE = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g;
const TICKET_RE = new RegExp(`\\b(?:${CONFIG.jira.ticketPattern})\\b`, 'g');
const idToFile = new Map();
const running = new Map();
const threadLifecycle = createThreadLifecycle({
  projectsDir: PROJECTS_DIR,
  stateFile: path.join(DATA_DIR, 'thread-state.json'),
  isRunning: (id) => running.has(id),
});

const humanText = (content) => {
  const parts = typeof content === 'string' ? [content] : (content || []).filter((c) => c.type === 'text').map((c) => c.text);
  const text = parts
    .join('\n')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .trim();
  if (text === '' || /^<(command-|local-command|bash-|task-notification)/.test(text)) return '';
  return text;
};

const BIG_LINE = 30_000;
const parseLines = async (file, { skipBig = false } = {}) => {
  const raw = await fsp.readFile(file, 'utf8');
  const out = [];
  for (const line of raw.split('\n')) {
    if (line === '') continue;
    if (skipBig && line.length > BIG_LINE && line.includes('"tool_result"')) {
      const id = line.match(/"tool_use_id":"([\w-]+)"/)?.[1];
      out.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: line.slice(0, 4000) }] } });
      continue;
    }
    try {
      out.push(JSON.parse(line));
    } catch {
      /* partial line while the session is being written */
    }
  }
  return out;
};

// the prompts the user typed since `from`, tagged with the task each thread belongs to
const promptCache = new Map();
const threadPrompts = async (file, id) => {
  const prompts = [];
  let title = ''; let branch = '';
  for (const l of await parseLines(file, { skipBig: true })) {
    if (l.isSidechain) continue;
    if (l.type === 'custom-title' && l.customTitle) title = l.customTitle;
    if (l.type !== 'user' || l.isMeta) continue;
    if (String(l.entrypoint || '').startsWith('sdk')) return []; // headless runs are not the user working
    const text = humanText(l.message?.content);
    const at = Date.parse(l.timestamp);
    if (text === '' || !Number.isFinite(at)) continue;
    if (l.gitBranch && l.gitBranch !== 'HEAD') branch = l.gitBranch;
    prompts.push({ at, text });
  }
  if (!prompts.length || prompts[0].text.startsWith('<scheduled-task')) return [];
  title ||= prompts[0].text.split('\n')[0].slice(0, 90);
  const ticket = [branch, title, ...prompts.map((p) => p.text)].join(' ').match(TICKET_RE)?.[0] || '';
  return prompts.map(({ at }) => ({ at, key: ticket || id, ticket, title }));
};
const promptsSince = async (from) => {
  const out = [];
  for (const dir of await fsp.readdir(PROJECTS_DIR).catch(() => [])) {
    for (const f of await fsp.readdir(path.join(PROJECTS_DIR, dir)).catch(() => [])) {
      if (!f.endsWith('.jsonl')) continue;
      const file = path.join(PROJECTS_DIR, dir, f);
      const st = await fsp.stat(file).catch(() => null);
      if (!st || st.mtimeMs < from) continue;
      let hit = promptCache.get(file);
      if (hit?.mtimeMs !== st.mtimeMs) {
        hit = { mtimeMs: st.mtimeMs, prompts: await threadPrompts(file, f.slice(0, -6)).catch(() => []) };
        promptCache.set(file, hit);
      }
      out.push(...hit.prompts.filter((p) => p.at >= from));
    }
  }
  return out;
};

const buildMeta = async (file, id, mtimeMs) => {
  const lines = await parseLines(file, { skipBig: true });
  let title = '';
  let firstPrompt = '';
  let cwd = '';
  let branch = '';
  let prompts = 0;
  let lastText = '';
  let lastTs = '';
  const hay = [];
  const branches = new Set();
  const files = new Set();
  const prs = new Map();
  const prCreateIds = new Set();
  let commits = 0;
  let pushes = 0;
  const notePr = (repo, number, created) => {
    const key = `${repo}#${number}`;
    const cur = prs.get(key) || { key, repo, number: Number(number), mentions: 0, created: false };
    cur.mentions += 1;
    cur.created = cur.created || created;
    prs.set(key, cur);
  };
  for (const l of lines) {
    if (l.isSidechain) continue;
    if (l.type === 'custom-title' && l.customTitle) title = l.customTitle;
    if (l.cwd && cwd === '') cwd = l.cwd;
    if (l.gitBranch) {
      branch = l.gitBranch;
      if (branch !== 'HEAD') branches.add(branch);
    }
    if (l.timestamp) lastTs = l.timestamp;
    if (l.type === 'user' && !l.isMeta) {
      const t = humanText(l.message?.content);
      if (t !== '') {
        prompts += 1;
        hay.push(t);
        if (firstPrompt === '') firstPrompt = t;
      }
      for (const c of Array.isArray(l.message?.content) ? l.message.content : []) {
        if (c.type !== 'tool_result') continue;
        const created = prCreateIds.has(c.tool_use_id);
        for (const m of JSON.stringify(c.content).matchAll(PR_URL_RE)) notePr(m[1], m[2], created);
      }
    }
    if (l.type === 'assistant') {
      const parts = l.message?.content || [];
      const t = parts.filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim();
      if (t !== '') {
        lastText = t;
        hay.push(t);
        for (const m of t.matchAll(PR_URL_RE)) notePr(m[1], m[2], false);
      }
      for (const c of parts.filter((p) => p.type === 'tool_use')) {
        const cmd = String(c.input?.command || '');
        if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(c.name) && c.input?.file_path) files.add(c.input.file_path);
        if (c.name === 'Bash' && /\bgh\s+pr\s+create\b/.test(cmd)) prCreateIds.add(c.id);
        if (c.name === 'Bash' && /\bgit\s+commit\b/.test(cmd)) commits += 1;
        if (c.name === 'Bash' && /\bgit\s+push\b/.test(cmd)) pushes += 1;
      }
    }
  }
  const text = hay.join('\n');
  const tickets = [...new Set([title, firstPrompt, ...branches, text.slice(0, 20000)].join(' ').match(TICKET_RE) || [])].slice(0, 8);
  const meta = {
    v: META_VERSION,
    scheduled: /^<scheduled-task/.test(firstPrompt),
    scheduledName: firstPrompt.match(/^<scheduled-task name="([^"]+)"/)?.[1] || '',
    id,
    title: title || firstPrompt.split('\n')[0].slice(0, 90) || '(sin título)',
    cwd,
    project: cwd ? path.basename(cwd) : '',
    branch,
    prompts,
    lastText: lastText.slice(0, 220),
    updatedAt: lastTs || new Date(mtimeMs).toISOString(),
    mtimeMs,
    tickets,
    branches: [...branches].slice(-6),
    prs: [...prs.values()].sort((a, b) => Number(b.created) - Number(a.created) || b.mentions - a.mentions).slice(0, 10),
    files: [...files].map((f) => f.replace(`${cwd}/`, '')).slice(-40),
    filesCount: files.size,
    commits,
    pushes,
  };
  hayCache.set(id, {
    head: `${meta.title}\n${tickets.join(' ')} ${meta.branches.join(' ')} ${meta.prs.map((p) => p.key).join(' ')}\n${[...files].join(' ')}`,
    body: text.slice(0, 120_000),
  });
  return meta;
};

const snippet = (text, terms) => {
  const lower = text.toLowerCase();
  const i = Math.min(...terms.map((t) => lower.indexOf(t)).filter((x) => x >= 0));
  if (!Number.isFinite(i)) return '';
  return `${i > 60 ? '…' : ''}${text.slice(Math.max(0, i - 60), i + 140).replace(/\s+/g, ' ')}…`;
};

const searchThreads = async (q, days = 365, visibility = 'active') => {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const threads = await scanThreads(days, visibility);
  return threads
    .map((t) => {
      const entry = hayCache.get(t.id) || { head: '', body: '' };
      const hay = `${entry.head}\n${entry.body}`;
      const lower = hay.toLowerCase();
      if (!terms.every((x) => lower.includes(x))) return null;
      const titleHit = terms.every((x) => t.title.toLowerCase().includes(x));
      return { id: t.id, thread: t, score: (titleHit ? 100 : 0) + terms.reduce((n, x) => n + lower.split(x).length - 1, 0), snippet: snippet(entry.body, terms) || snippet(entry.head, terms) };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
};

const scanThreads = async (days = 14, visibility = 'active') => {
  const states = await threadLifecycle.snapshot();
  const dirs = await fsp.readdir(PROJECTS_DIR, { withFileTypes: true }).catch(() => []);
  const files = [];
  for (const d of dirs) {
    if (!d.isDirectory() || d.name.includes('scratchpad')) continue;
    const dir = path.join(PROJECTS_DIR, d.name);
    for (const f of await fsp.readdir(dir).catch(() => [])) {
      if (!f.endsWith('.jsonl')) continue;
      const p = path.join(dir, f);
      const st = await fsp.stat(p).catch(() => null);
      if (st) files.push({ p, id: f.slice(0, -6), mtimeMs: st.mtimeMs });
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  files.forEach((f) => idToFile.set(f.id, f.p));
  const cutoff = days > 0 ? Date.now() - days * DAY_MS : 0;
  const metas = await mapPool(
    files.filter((f) => f.mtimeMs >= cutoff && states[f.id]?.status !== 'deleted'
      && (visibility === 'all' || (states[f.id]?.status === 'archived') === (visibility === 'archived')))
      .slice(0, MAX_THREADS),
    4,
    async (f) => {
      const cached = metaCache.get(f.p);
      if (cached && cached.v === META_VERSION && cached.mtimeMs === f.mtimeMs) return cached;
      const meta = await buildMeta(f.p, f.id, f.mtimeMs).catch(() => null);
      if (meta) {
        metaCache.set(f.p, meta);
        indexDirty = true;
      }
      return meta;
    },
  );
  const current = await threadLifecycle.snapshot();
  for (const [file, meta] of metaCache) {
    if (current[meta.id]?.status !== 'deleted') continue;
    metaCache.delete(file);
    hayCache.delete(meta.id);
    idToFile.delete(meta.id);
    indexDirty = true;
  }
  saveIndex().catch(() => {});
  const now = Date.now();
  return metas
    .filter((m) => m && m.prompts > 0 && current[m.id]?.status !== 'deleted'
      && (visibility === 'all' || (current[m.id]?.status === 'archived') === (visibility === 'archived')))
    .map((m) => ({ ...m, archived: current[m.id]?.status === 'archived',
      running: running.has(m.id) || now - m.mtimeMs < 15_000 }));
};

const clip = (v, n) => {
  const str = typeof v === 'string' ? v : JSON.stringify(v ?? '');
  return str.length > n ? `${str.slice(0, n)}…` : str;
};
const slimInput = (input = {}) =>
  Object.fromEntries(
    Object.entries(input).map(([k, v]) => [k, typeof v === 'string' ? clip(v, 4000) : JSON.stringify(v ?? '').length < 6000 ? v : '[omitido]']),
  );
const toolBlock = (c) => {
  const input = c.input || {};
  const detail = input.command || input.file_path || input.pattern || input.description || input.query || input.url || input.prompt || '';
  return {
    type: 'tool',
    id: c.id,
    name: c.name.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, ''),
    rawName: c.name,
    detail: String(detail).slice(0, 140),
    input: slimInput(input),
  };
};
const resultText = (content) =>
  clip(typeof content === 'string' ? content : (content || []).map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n'), 3000);

const loadTranscript = async (id) => {
  if ((await threadLifecycle.snapshot())[id]?.status === 'deleted') return null;
  let file = idToFile.get(id);
  if (!file) {
    await scanThreads(1);
    file = idToFile.get(id);
  }
  if (!file) return null;
  const lines = await parseLines(file);
  const messages = [];
  const toolById = new Map();
  let cur = null;
  const flush = () => {
    if (cur && cur.blocks.length > 0) messages.push(cur);
    cur = null;
  };
  for (const l of lines) {
    if (l.isSidechain) continue;
    if (l.type === 'user' && !l.isMeta) {
      for (const c of Array.isArray(l.message?.content) ? l.message.content : []) {
        const blk = c.type === 'tool_result' ? toolById.get(c.tool_use_id) : null;
        if (blk) Object.assign(blk, { result: resultText(c.content), error: Boolean(c.is_error) });
      }
      const t = humanText(l.message?.content);
      if (t === '') continue;
      flush();
      messages.push({ role: 'user', blocks: [{ type: 'text', text: t }], ts: l.timestamp });
    } else if (l.type === 'assistant') {
      cur = cur || { role: 'assistant', blocks: [], ts: l.timestamp };
      for (const c of l.message?.content || []) {
        if (c.type === 'text' && c.text.trim() !== '') cur.blocks.push({ type: 'text', text: c.text });
        if (c.type === 'tool_use') {
          const blk = toolBlock(c);
          toolById.set(c.id, blk);
          cur.blocks.push(blk);
        }
      }
    }
  }
  flush();
  return messages.slice(-80);
};

const renameThread = async (id, title) => {
  await threadLifecycle.assertRunnable(id);
  if (!idToFile.has(id)) await scanThreads(1);
  const file = idToFile.get(id);
  if (!file) throw new Error('hilo no encontrado');
  await fsp.appendFile(file, `${JSON.stringify({ type: 'custom-title', customTitle: String(title).slice(0, 120), sessionId: id })}\n`);
};

// ----------------------------------------------------------- commands / files

const BUILTIN_COMMANDS = [
  ['compact', 'Compactar el contexto del hilo'],
  ['context', 'Ver el uso de contexto'],
  ['cost', 'Ver costo de la sesión'],
  ['init', 'Generar CLAUDE.md'],
  ['review', 'Revisar un PR'],
  ['security-review', 'Revisión de seguridad de los cambios'],
];

const readFrontmatter = async (file) => {
  const text = await fsp.readFile(file, 'utf8').catch(() => '');
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  const fm = {};
  for (const line of m ? m[1].split('\n') : []) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv) fm[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
  }
  return fm;
};

const scanCommands = async (cwd) => {
  const out = new Map();
  const add = (name, description, source) => {
    if (!out.has(name)) out.set(name, { name, description: description.slice(0, 140), source });
  };
  const roots = [[path.join(cwd, '.claude'), 'proyecto'], [path.join(cwd, '.agents'), 'proyecto'], [path.join(HOME, '.claude'), 'usuario']];
  for (const [root, source] of roots) {
    for (const d of await fsp.readdir(path.join(root, 'skills'), { withFileTypes: true }).catch(() => [])) {
      if (!d.isDirectory() && !d.isSymbolicLink()) continue;
      const fm = await readFrontmatter(path.join(root, 'skills', d.name, 'SKILL.md'));
      add(/^[\w:.-]+$/.test(fm.name || '') ? fm.name : d.name, fm.description || '', source);
    }
    for (const f of await fsp.readdir(path.join(root, 'commands')).catch(() => [])) {
      if (!f.endsWith('.md')) continue;
      const fm = await readFrontmatter(path.join(root, 'commands', f));
      add(f.slice(0, -3), fm.description || '', source);
    }
  }
  const init = await readJsonFile('init.json', {});
  for (const n of init.slashCommands || []) add(n, '', 'sesión');
  for (const [n, d] of BUILTIN_COMMANDS) add(n, d, 'built-in');
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
};

const fileCache = new Map();
const listFiles = (cwd) =>
  new Promise((resolve) => {
    const hit = fileCache.get(cwd);
    if (hit && Date.now() - hit.at < 30_000) return resolve(hit.files);
    execFile('git', ['ls-files', '-co', '--exclude-standard'], { cwd, maxBuffer: 50 * 1024 * 1024 }, (err, stdout) => {
      const files = err ? [] : stdout.split('\n').filter(Boolean);
      fileCache.set(cwd, { at: Date.now(), files });
      resolve(files);
    });
  });

const searchFiles = async (cwd, q) => {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const files = await listFiles(cwd);
  return files
    .filter((f) => terms.every((t) => f.toLowerCase().includes(t)))
    .sort((a, b) => a.length - b.length)
    .slice(0, 20);
};

// rama actual + cambios sin commitear + ahead/behind, desde `git status -b`
const gitBranch = (cwd) =>
  new Promise((resolve) => {
    execFile('git', ['status', '--porcelain=v1', '-b'], { cwd, timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(null);
      const [head, ...rest] = stdout.split('\n');
      const m = head.match(/^## (?:No commits yet on )?(.+?)(?:\.\.\.(\S+))?(?: \[(.+)\])?$/) || [];
      const track = m[3] || '';
      resolve({
        branch: m[1]?.startsWith('HEAD (') ? 'HEAD desacoplado' : m[1] || '?',
        upstream: m[2] || '',
        ahead: Number(track.match(/ahead (\d+)/)?.[1] || 0),
        behind: Number(track.match(/behind (\d+)/)?.[1] || 0),
        changes: rest.filter(Boolean).length,
      });
    });
  });

// código del servidor modificado después de arrancar → el cliente avisa que hace falta reiniciar
const serverStatus = async () => {
  const files = (await fsp.readdir(ROOT)).filter((f) => /\.(c|m)?js$/.test(f));
  const changed = [];
  for (const f of files) if ((await fsp.stat(path.join(ROOT, f))).mtimeMs > BOOT_AT) changed.push(f);
  return { bootAt: new Date(BOOT_AT).toISOString(), stale: changed.length > 0, changed, running: running.size, canRestart: process.env.XPC_SERVICE_NAME === SERVICE_LABEL };
};
// bajo launchd: kickstart -k mata este proceso y lo vuelve a levantar
const restartServer = () => {
  const uid = process.getuid();
  spawn('/bin/launchctl', ['kickstart', '-k', `gui/${uid}/${SERVICE_LABEL}`], { detached: true, stdio: 'ignore' }).unref();
};

// git clones directly under reposDir: offered as places to start a thread even before using them
const listRepos = async () => {
  if (!REPOS_DIR) return [];
  const entries = await fsp.readdir(REPOS_DIR, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && fs.existsSync(path.join(REPOS_DIR, e.name, '.git')))
    .map((e) => path.join(REPOS_DIR, e.name));
};

const resolveCwd = (cwd) => {
  const resolved = path.resolve(cwd || HOME);
  if (!resolved.startsWith(HOME) || !fs.existsSync(resolved)) throw new Error(`cwd inválido: ${cwd}`);
  return resolved;
};

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const strList = (v) => (Array.isArray(v) ? v.map(String).filter((x) => x.trim() !== '') : []);

const buildRunArgs = (body, mode) => {
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', mode];
  if (body.sessionId) {
    args.push('--resume', String(body.sessionId));
    if (body.fork) args.push('--fork-session');
  }
  if (typeof body.model === 'string' && body.model !== '') args.push('--model', body.model);
  if (EFFORTS.includes(body.effort)) args.push('--effort', body.effort);
  if (typeof body.appendSystemPrompt === 'string' && body.appendSystemPrompt.trim() !== '') args.push('--append-system-prompt', body.appendSystemPrompt);
  if (Number(body.maxBudget) > 0) args.push('--max-budget-usd', String(Number(body.maxBudget)));
  const dirs = strList(body.addDirs).map(resolveCwd);
  if (dirs.length) args.push('--add-dir', ...dirs);
  if (strList(body.allowedTools).length) args.push('--allowedTools', ...strList(body.allowedTools));
  if (strList(body.disallowedTools).length) args.push('--disallowedTools', ...strList(body.disallowedTools));
  return args;
};

const handleRun = async (req, res) => {
  const body = await readBody(req, 30_000_000);
  const prompt = String(body.prompt || '').trim();
  const images = (Array.isArray(body.images) ? body.images : []).filter((i) => IMAGE_TYPES.includes(i.mediaType) && typeof i.data === 'string').slice(0, 6);
  if (prompt === '' && images.length === 0) return json(res, { error: 'prompt vacío' }, 400);
  const cwd = resolveCwd(body.cwd);
  // the CLI calls Desktop's "Manual" mode `manual`; the UI keeps Desktop's internal `default`
  const mode = body.permissionMode === 'default' ? 'manual'
    : ['manual', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'].includes(body.permissionMode) ? body.permissionMode : 'auto';
  if (body.sessionId) await threadLifecycle.assertRunnable(body.sessionId);
  const args = buildRunArgs(body, mode);

  const runId = `run_${Date.now()}`;
  let sessionId = body.sessionId && !body.fork ? body.sessionId : null;
  const child = spawn('claude', args, { cwd, env: cleanEnv() });
  running.set(sessionId || runId, { child, cwd, startedAt: Date.now() });

  res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
  const emit = (obj) => res.writable && res.write(`${JSON.stringify(obj)}\n`);
  emit({ t: 'start', key: sessionId || runId });

  let reportedFailure = false;
  const onEvent = (ev) => {
    if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) {
      if (!sessionId) {
        running.set(ev.session_id, running.get(runId));
        running.delete(runId);
      }
      sessionId = ev.session_id;
      const info = { model: ev.model, tools: (ev.tools || []).length, mcp: ev.mcp_servers || [], skills: ev.skills || [], slashCommands: ev.slash_commands || [], agents: ev.agents || [], permissionMode: ev.permissionMode };
      writeJsonFile('init.json', { slashCommands: info.slashCommands }).catch(() => {});
      return emit({ t: 'init', sessionId, ...info });
    }
    if (ev.parent_tool_use_id) return null;
    if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta') {
      const d = ev.event.delta;
      if (d.type === 'text_delta') emit({ t: 'delta', kind: 'text', text: d.text });
      if (d.type === 'thinking_delta') emit({ t: 'delta', kind: 'thinking', text: d.thinking });
    } else if (ev.type === 'assistant') {
      for (const c of ev.message?.content || []) {
        if (c.type === 'text') emit({ t: 'text', text: c.text });
        if (c.type === 'thinking' && c.thinking) emit({ t: 'thinking', text: c.thinking });
        if (c.type === 'tool_use') emit({ t: 'tool', ...toolBlock(c) });
      }
    } else if (ev.type === 'user') {
      for (const c of Array.isArray(ev.message?.content) ? ev.message.content : []) {
        if (c.type === 'tool_result') emit({ t: 'tool_result', id: c.tool_use_id, text: resultText(c.content), error: Boolean(c.is_error) });
      }
    } else if (ev.type === 'result') {
      if (ev.is_error || ev.api_error_status >= 400) {
        const error = describeClaudeFailure(ev);
        reportedFailure = true;
        return emit({ t: 'error', message: error.message, code: error.code, resetAt: error.resetAt });
      }
      emit({
        t: 'result',
        cost: ev.total_cost_usd,
        ms: ev.duration_ms,
        turns: ev.num_turns,
        usage: ev.usage ? { input: ev.usage.input_tokens, output: ev.usage.output_tokens, cacheRead: ev.usage.cache_read_input_tokens } : null,
        isError: Boolean(ev.is_error),
        denials: (ev.permission_denials || []).map((d) => ({ tool: d.tool_name, input: slimInput(d.tool_input) })),
      });
    }
    return null;
  };

  let buf = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try {
        onEvent(JSON.parse(line));
      } catch {
        /* non-JSON line */
      }
    }
  });
  child.stderr.on('data', (c) => {
    stderr = (stderr + c).slice(-2000);
  });
  child.on('close', (code) => {
    running.delete(sessionId || runId);
    if (code !== 0 && !reportedFailure) {
      const error = describeClaudeFailure(stderr);
      emit({ t: 'error', message: error.message, code: error.code, resetAt: error.resetAt });
    }
    emit({ t: 'done' });
    res.end();
  });
  const content = [
    ...(prompt === '' ? [] : [{ type: 'text', text: prompt }]),
    ...images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } })),
  ];
  child.stdin.end(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`);
};

const handleStop = async (req, res) => {
  const { key } = await readBody(req);
  const run = running.get(key);
  if (run) run.child.kill('SIGTERM');
  json(res, { ok: Boolean(run) });
};

// -------------------------------------------------------------------- PRs

const CHECKS = `contexts(first: 60) { nodes { __typename
  ... on CheckRun { name status conclusion detailsUrl completedAt }
  ... on StatusContext { context state targetUrl description createdAt } } }`;

// GitHub Actions check runs + Jenkins status contexts → one list; reruns collapse by name
const CHECK_STATE = { SUCCESS: 'ok', NEUTRAL: 'ok', SKIPPED: 'skip', FAILURE: 'fail', ERROR: 'fail', TIMED_OUT: 'fail',
  CANCELLED: 'fail', ACTION_REQUIRED: 'fail', STARTUP_FAILURE: 'fail', STALE: 'skip', PENDING: 'run', EXPECTED: 'run' };
const normalizeChecks = (rollup) => {
  const byName = new Map();
  for (const c of rollup?.contexts?.nodes || []) {
    const name = c.name || c.context || '';
    const state = c.__typename === 'CheckRun' ? (c.status === 'COMPLETED' ? CHECK_STATE[c.conclusion] || 'ok' : 'run') : CHECK_STATE[c.state] || 'run';
    const check = { name, state, url: c.detailsUrl || c.targetUrl || '', desc: c.description || '' };
    const prev = byName.get(name);
    if (!prev || prev.state === 'skip' || state !== 'skip') byName.set(name, check);
  }
  const checks = [...byName.values()].sort((a, b) => ['fail', 'run', 'ok', 'skip'].indexOf(a.state) - ['fail', 'run', 'ok', 'skip'].indexOf(b.state));
  const count = (st) => checks.filter((c) => c.state === st).length;
  return { checks, summary: { ok: count('ok'), fail: count('fail'), run: count('run'), skip: count('skip') } };
};

const PR_FIELDS = `
  number title url isDraft updatedAt createdAt headRefName baseRefName additions deletions changedFiles
  mergeable reviewDecision
  author { login }
  repository { nameWithOwner name }
  labels(first: 6) { nodes { name } }
  reviewRequests(first: 8) { nodes { requestedReviewer { ... on User { login } ... on Team { name } } } }
  latestReviews(first: 10) { nodes { state submittedAt author { login } } }
  reviewThreads(first: 100) { nodes { isResolved } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state ${CHECKS} } } } }
`;

const ghExec = (args) =>
  new Promise((resolve, reject) => {
    execFile(GH, args, { maxBuffer: 20 * 1024 * 1024, env: cleanEnv() }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr.trim() || err.message));
      else resolve(stdout);
    });
  });

let prCache = { at: 0, data: null };

const normalizePr = (n, login) => {
  const reviews = n.latestReviews.nodes.map((r) => ({ login: r.author?.login, state: r.state, at: r.submittedAt }));
  const mine = reviews.find((r) => r.login === login);
  const unresolved = n.reviewThreads.nodes.filter((t) => !t.isResolved).length;
  const rollup = n.commits.nodes[0]?.commit.statusCheckRollup;
  const ci = rollup?.state || null;
  const { checks, summary: checkSummary } = normalizeChecks(rollup);
  const localDir = path.join(REPOS_DIR, n.repository.name);
  const flags = [];
  if (n.reviewDecision === 'CHANGES_REQUESTED') flags.push('changes');
  if (ci === 'FAILURE' || ci === 'ERROR') flags.push('ci');
  if (n.mergeable === 'CONFLICTING') flags.push('conflict');
  if (unresolved > 0) flags.push('unresolved');
  return {
    key: `${n.repository.nameWithOwner}#${n.number}`,
    number: n.number,
    title: n.title,
    url: n.url,
    repo: n.repository.nameWithOwner,
    repoName: n.repository.name,
    localDir: fs.existsSync(localDir) ? localDir : null,
    isDraft: n.isDraft,
    author: n.author?.login,
    branch: n.headRefName,
    base: n.baseRefName,
    updatedAt: n.updatedAt,
    createdAt: n.createdAt,
    additions: n.additions,
    deletions: n.deletions,
    files: n.changedFiles,
    reviewDecision: n.reviewDecision,
    mergeable: n.mergeable,
    ci,
    checks,
    checkSummary,
    unresolved,
    labels: n.labels.nodes.map((l) => l.name),
    reviews,
    requested: n.reviewRequests.nodes.map((r) => r.requestedReviewer?.login || r.requestedReviewer?.name).filter(Boolean),
    myReview: mine?.state || null,
    updatedSinceMyReview: mine ? Date.parse(n.updatedAt) - Date.parse(mine.at) > 120_000 : false,
    flags,
  };
};

const loadPrs = async (force) => {
  if (!force && prCache.data && Date.now() - prCache.at < 60_000) return prCache.data;
  const login = (await ghExec(['api', 'user', '--jq', '.login'])).trim();
  const query = `
    query {
      viewer { pullRequests(first: 50, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { ...F } } }
      toReview: search(query: "is:pr is:open review-requested:${login} archived:false", type: ISSUE, first: 50) { nodes { ...F } }
      reviewed: search(query: "is:pr is:open reviewed-by:${login} -author:${login} archived:false", type: ISSUE, first: 30) { nodes { ...F } }
    }
    fragment F on PullRequest { ${PR_FIELDS} }`;
  const raw = JSON.parse(await ghExec(['api', 'graphql', '-f', `query=${query}`]));
  const d = raw.data;
  const norm = (nodes) => nodes.filter((n) => n && n.number).map((n) => normalizePr(n, login));
  const toReview = norm(d.toReview.nodes);
  const reviewed = norm(d.reviewed.nodes).filter((p) => !toReview.some((r) => r.key === p.key));
  prCache = { at: Date.now(), data: { login, fetchedAt: new Date().toISOString(), mine: norm(d.viewer.pullRequests.nodes), toReview, reviewed } };
  notifier.prs(prCache.data);
  return prCache.data;
};

// ------------------------------------------------------------------ Health: master + PR metrics

const CORE_REPOS = ORG ? CONFIG.github.coreRepos : [];
let healthCache = { at: 0, data: null };
const median = (xs) => {
  const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? (v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : null;
};
const hoursBetween = (a, b) => (a && b ? (Date.parse(b) - Date.parse(a)) / 3_600_000 : NaN);

const loadHealth = async (force) => {
  if (!force && healthCache.data && Date.now() - healthCache.at < 4 * 60_000) return healthCache.data;
  const login = (await ghExec(['api', 'user', '--jq', '.login'])).trim();
  const since = new Date(Date.now() - 30 * DAY_MS).toISOString().slice(0, 10);
  const repos = CORE_REPOS.map((name, i) => `r${i}: repository(owner: "${ORG}", name: "${name}") { nameWithOwner url
    defaultBranchRef { name target { ... on Commit { history(first: 10) { nodes {
      abbreviatedOid messageHeadline committedDate url author { name user { login } }
      statusCheckRollup { state ${CHECKS} } } } } } } }`).join('\n');
  const query = `query {
    ${repos}
    merged: search(query: "is:pr author:${login} is:merged merged:>=${since}", type: ISSUE, first: 100) { issueCount nodes { ... on PullRequest {
      createdAt mergedAt additions deletions repository { nameWithOwner }
      reviews(first: 10) { nodes { submittedAt author { login } } } } } }
  }`;
  const d = JSON.parse(await ghExec(['api', 'graphql', '-f', `query=${query}`])).data;
  const master = CORE_REPOS.map((_, i) => d[`r${i}`]).filter(Boolean).map((r) => {
    const commits = (r.defaultBranchRef?.target?.history?.nodes || []).map((c) => ({
      sha: c.abbreviatedOid, title: c.messageHeadline, at: c.committedDate, url: c.url,
      author: c.author?.user?.login || c.author?.name || '', state: c.statusCheckRollup?.state || null,
      ...normalizeChecks(c.statusCheckRollup),
    }));
    const checked = commits.filter((c) => c.state);
    const head = checked[0] || null;
    const broken = head && ['FAILURE', 'ERROR'].includes(head.state);
    const redSince = broken ? checked.findIndex((c) => !['FAILURE', 'ERROR'].includes(c.state)) : 0;
    return { repo: r.nameWithOwner, url: r.url, branch: r.defaultBranchRef?.name || '', head, broken,
      redCommits: broken ? (redSince === -1 ? checked.length : redSince) : 0, lastGreen: checked.find((c) => c.state === 'SUCCESS') || null,
      recent: commits.slice(0, 5).map(({ sha, title, at, url, author, state }) => ({ sha, title, at, url, author, state })) };
  });
  const merged = (d.merged.nodes || []).filter((n) => n.mergedAt);
  const human = (who) => who && who !== login && who !== 'github-actions' && !who.endsWith('[bot]') && !/^(claude|codex|copilot)/i.test(who);
  const firstReview = (n) => (n.reviews.nodes.filter((r) => human(r.author?.login)).map((r) => r.submittedAt).sort()[0]) || null;
  const weeks = [3, 2, 1, 0].map((w) => merged.filter((n) => {
    const age = (Date.now() - Date.parse(n.mergedAt)) / (7 * DAY_MS);
    return age >= w && age < w + 1;
  }).length);
  const open = prCache.data?.mine || [];
  const metrics = {
    since, merged: d.merged.issueCount, sampled: merged.length, weeks,
    leadHours: median(merged.map((n) => hoursBetween(n.createdAt, n.mergedAt))),
    firstReviewHours: median(merged.map((n) => hoursBetween(n.createdAt, firstReview(n)))),
    medianSize: median(merged.map((n) => n.additions + n.deletions)),
    open: open.length,
    openFailing: open.filter((p) => p.flags.includes('ci')).length,
    openWaiting: open.filter((p) => !p.isDraft && !p.reviews.length).length,
    oldestOpenDays: open.length ? Math.floor(Math.max(...open.map((p) => Date.now() - Date.parse(p.createdAt))) / DAY_MS) : 0,
  };
  healthCache = { at: Date.now(), data: { fetchedAt: new Date().toISOString(), master, metrics } };
  notifier.master(master);
  return healthCache.data;
};

// ------------------------------------------------------------------ Deploy check (is a task's PR in prod?)

// The team's own script is the source of truth (config deployCheck.command, "{url}" = PR url).
// Exit codes: 0 in prod, 2 not merged, 3 merged without release tag, 4 tagged but not deployed.
const PROD_CHECK = CONFIG.deployCheck.command;
const PROD_CHECK_BIN = PROD_CHECK.split(/\s+/)[0] || '';
const TAGGED_REPOS = new Set(CONFIG.deployCheck.repos);
const PR_URL_SAFE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
const PROD_EXIT = { 0: 'prod', 2: 'not_merged', 3: 'no_tag', 4: 'pending' };
const prodCache = new Map();
let prodQueue = Promise.resolve();

const runProdCheck = (url) => {
  if (!PR_URL_SAFE.test(url)) return Promise.resolve({ status: 'error', message: 'URL de PR inválida' });
  const cached = prodCache.get(url);
  if (cached && (cached.status === 'prod' || Date.now() - cached.at < 5 * 60_000)) return Promise.resolve(cached);
  // one at a time: the script runs git fetch in the local clone
  const job = prodQueue.then(() => new Promise((resolve) => {
    // the url travels as $1, never interpolated into the shell string
    const script = PROD_CHECK.includes('{url}') ? PROD_CHECK.replaceAll('{url}', '"$1"') : `${PROD_CHECK} "$1"`;
    execFile('/bin/bash', ['-c', script, 'devtower', url], { cwd: fs.existsSync(path.dirname(PROD_CHECK_BIN)) ? path.dirname(PROD_CHECK_BIN) : HOME, timeout: 120_000, env: cleanEnv() }, (err, stdout) => {
      const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
      const out = String(stdout || '');
      const result = {
        at: Date.now(), status: PROD_EXIT[code] || 'error',
        firstTag: /Primer tag que incluye el PR: (\S+)/.exec(out)?.[1] || null,
        prodTag: /Tag actual en producción: (\S+)/.exec(out)?.[1] || null,
        message: out.trim().split('\n').filter(Boolean).pop()?.replace(/^\W+/, '') || (err?.killed ? 'El script tardó demasiado' : 'Sin salida del script'),
      };
      if (result.status !== 'error') prodCache.set(url, result);
      resolve(result);
    });
  }));
  prodQueue = job.catch(() => {});
  return job;
};

// PRs of a ticket and its subtasks: key in the title or the ticket number in the branch
const ticketPrs = async (keys) => {
  const query = `query { ${keys.map((k, i) => `k${i}: search(query: "${ORG ? `org:${ORG}` : 'involves:@me'} is:pr ${k}", type: ISSUE, first: 20) { nodes { ... on PullRequest {
    number url title state merged mergedAt headRefName repository { nameWithOwner } } } }`).join('\n')} }`;
  const d = JSON.parse(await ghExec(['api', 'graphql', '-f', `query=${query}`])).data;
  const prs = new Map();
  keys.forEach((k, i) => {
    const [tracker, num] = k.split('-');
    for (const n of d[`k${i}`]?.nodes || []) {
      if (!n?.url) continue;
      const branch = (n.headRefName || '').toLowerCase();
      if (n.title.includes(k) || branch.includes(`${num}_${tracker.toLowerCase()}`)) prs.set(n.url, { ...n, ticket: k });
    }
  });
  return [...prs.values()];
};

const deployCheck = async (key) => {
  const issue = assertJiraKey(key);
  const { items = [] } = await readJiraCache({});
  const keys = [issue, ...items.filter((i) => i.parent === issue).map((i) => i.key)].slice(0, 15);
  const prs = await ticketPrs(keys);
  const results = [];
  for (const pr of prs) {
    const repo = pr.repository.nameWithOwner;
    const base = { repo, number: pr.number, url: pr.url, title: pr.title, ticket: pr.ticket, mergedAt: pr.mergedAt };
    if (!pr.merged) results.push({ ...base, status: pr.state === 'OPEN' ? 'open' : 'closed' });
    else if (!TAGGED_REPOS.has(repo)) results.push({ ...base, status: 'merged_untracked' });
    else if (!PROD_CHECK_BIN || !fs.existsSync(PROD_CHECK_BIN)) results.push({ ...base, status: 'error', message: PROD_CHECK ? `No encontré ${PROD_CHECK_BIN}` : 'Configurá deployCheck.command en la config' });
    else results.push({ ...base, ...(await runProdCheck(pr.url)) });
  }
  const verifiable = results.filter((r) => r.status !== 'closed');
  const overall = !verifiable.length ? 'no_prs'
    : verifiable.every((r) => r.status === 'prod') ? 'prod'
      : verifiable.every((r) => ['prod', 'merged_untracked'].includes(r.status)) ? 'prod_partial'
        : verifiable.some((r) => r.status === 'open') ? 'open' : 'pending';
  return { key: issue, keys, overall, results, checkedAt: new Date().toISOString() };
};

// ------------------------------------------------------------------ Close flow (task already in prod)

// Signals that a change should be checked impersonating the customer before closing
const impersonateHint = (issue) => {
  const reasons = [];
  const escalated = issue.labels.filter((l) => CONFIG.jira.supportLabels.includes(l));
  if (escalated.length) reasons.push(`Viene de soporte (${escalated.join(', ')}): lo reportó un cliente`);
  const text = [issue.summary, issue.description, ...issue.comments.map((c) => c.text)].join('\n');
  if (/imperson/i.test(text)) reasons.push('Menciona impersonate en la descripción o los comentarios');
  if (/\b(cliente|customer|cuenta|company|empresa)\b/i.test(issue.summary)) reasons.push('El título refiere a un cliente o cuenta puntual');
  if (issue.type === 'Error' && !reasons.length) reasons.push('Es un error: conviene reproducir el caso original');
  return { likely: reasons.length > 0, reasons };
};

const closeContext = async (key) => {
  const issueKey = assertJiraKey(key);
  if ((await providerOf(issueKey)) === 'mirror') {
    const [issue, me, transitions] = await Promise.all([mirror().issue(issueKey), mirror().me(), mirror().transitions(issueKey)]);
    return { issue, me, transitions, impersonate: impersonateHint(issue) };
  }
  if (!(await direct.has('jira'))) throw Object.assign(new Error('Cerrar tareas requiere el token de Jira en el Keychain.'), { code: 'token_missing', status: 503 });
  const [issue, me, transitions] = await Promise.all([direct.jira.issue(issueKey), direct.jira.me(), direct.jira.transitions(issueKey)]);
  return { issue, me, transitions, impersonate: impersonateHint(issue) };
};

// explicit "Redactar con Claude": no tools, only the text it receives
const draftCloseComment = async (key, notes) => {
  const { issue } = await closeContext(key);
  const prompt = `Redactá un comentario breve para cerrar la tarea ${issue.key} "${issue.summary}" que ya está en producción.
Español rioplatense, primera persona, tono profesional y claro para alguien no técnico. Explicá qué se implementó y qué cambia para el usuario; si corresponde, cómo verificarlo. Sin saludos largos ni firma, máximo 8 líneas.
Descripción de la tarea:
<<<
${issue.description.slice(0, 2500)}
>>>
Datos del deploy y PRs:
<<<
${notes}
>>>
Devolvé ÚNICAMENTE el texto del comentario.`;
  const { text } = await runClaudeText(prompt, { maxTurns: 1, timeoutMs: 120_000 });
  return text.trim();
};

// ------------------------------------------------------------------ Clockify timer

const CLOCKIFY_ID = /^[a-f0-9]{24}$/;
const clockifyEntry = (b = {}) => {
  const description = String(b.description || '').trim().slice(0, 3000);
  if (!description) throw Object.assign(new Error('Falta la descripción'), { status: 400 });
  return { description, projectId: CLOCKIFY_ID.test(String(b.projectId || '')) ? b.projectId : '',
    tagIds: (Array.isArray(b.tagIds) ? b.tagIds : []).filter((t) => CLOCKIFY_ID.test(String(t))).slice(0, 20), billable: Boolean(b.billable) };
};
const findTask = async (key) => {
  const issueKey = assertJiraKey(key);
  const cached = (await readJiraCache({ items: [] })).items.find((i) => i.key === issueKey);
  const full = (await providerOf(issueKey)) === 'mirror' ? await mirror().issue(issueKey).catch(() => null) : await direct.jira.issue(issueKey).catch(() => null);
  return { key: issueKey, summary: full?.summary || cached?.summary || '', type: full?.type || cached?.type || '', labels: full?.labels || [] };
};
const startTaskTimer = async (key) => clockify.start(await clockify.taskEntry(await findTask(key)));

// ------------------------------------------------------------------ Slack

const slackState = { running: false, error: null, errorCode: null, resetAt: null };

const SLACK_ME = CONFIG.slack.userId || 'desconocido';
const refreshSlack = async ({ background = false } = {}) => {
  if (slackState.running || !providerOn('slack')) return;
  slackState.running = true;
  try {
    const viaApi = await direct.has('slack');
    if (background && !viaApi) return;
    Object.assign(slackState, { error: null, errorCode: null, resetAt: null });
    await writeJsonFile('slack.json', { fetchedAt: new Date().toISOString(), items: await direct.slack.pending() });
  } catch (error) {
    Object.assign(slackState, { error: error.code ? error.message : 'No se pudo actualizar Slack. Reintentá la consulta.',
      errorCode: error.code || 'slack_refresh_failed', resetAt: error.resetAt || null });
  } finally { slackState.running = false; }
};

// Gmail (read-only, direct API): pending threads, refreshed with the other sources
const gmailState = { running: false, error: null };
const refreshGmail = async () => {
  if (gmailState.running || !(await mail.status()).linked) return;
  gmailState.running = true;
  try {
    gmailState.error = null;
    await writeJsonFile('gmail.json', { fetchedAt: new Date().toISOString(), items: await mail.pending() });
  } catch (error) { gmailState.error = error.message; } finally { gmailState.running = false; }
};
const loadGmail = async () => {
  const cache = await readJsonFile('gmail.json', { fetchedAt: null, items: [] });
  const dismissed = new Set(await readJsonFile('dismissed.json', []));
  return { ...cache, items: cache.items.filter((i) => !dismissed.has(i.id)), ...gmailState, ...(await mail.status()) };
};

const SLACK_TOOL = 'mcp__claude_ai_Slack__';
const runClaudeText = (prompt, { allowed = [], disallowed = [], maxTurns = 8, timeoutMs = 120_000, cwd = HOME } = {}) =>
  new Promise((resolve, reject) => {
    const args = ['-p', '--output-format', 'json', '--model', 'sonnet', '--no-session-persistence', '--max-turns', String(maxTurns)];
    if (allowed.length) args.push('--allowedTools', ...allowed);
    if (disallowed.length) args.push('--disallowedTools', ...disallowed);
    const child = spawn('claude', args, { cwd, env: cleanEnv() });
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeoutMs);
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(Object.assign(new Error(`No se pudo iniciar Claude Code${e.code === 'ENOENT' && cwd && !fs.existsSync(cwd) ? ` (no existe la carpeta ${cwd})` : ''}. Verificá que esté instalado y que tu sesión esté activa.`),
        { code: 'claude_unavailable', status: 503 }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      try { resolve(parseClaudeResponse(out, err, code, timedOut)); } catch (error) { reject(error); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });

const CHANNEL_RE = /^[CDG][A-Z0-9]{8,}$/;
const SLACK_TS_RE = /^\d{10}\.\d{6}$/;
const realTs = (ts) => SLACK_TS_RE.test(ts || '') && !ts.endsWith('.000000');

// the listing model can invent ids; only trust values that look like real Slack ids
const slackTarget = (item) => {
  const link = String(item.permalink || '');
  const m = link.match(/archives\/([CDG][A-Z0-9]{8,})\/p(\d{10})(\d{6})/);
  const q = link.match(/[?&]thread_ts=(\d+\.\d+)/);
  const fromLink = m ? `${m[2]}.${m[3]}` : null;
  const ts = [item.slackTs, fromLink].find(realTs) || null;
  const threadTs = [item.threadTs, q?.[1], ts].find(realTs) || null;
  const channelId = [item.channelId, m?.[1]].find((c) => CHANNEL_RE.test(c || '')) || null;
  return { channelId, ts, threadTs, link: m ? link : '' };
};

const SLACK_READ_TOOLS = ['read_thread', 'read_channel', 'search_public_and_private', 'search_channels', 'read_user_profile'].map((n) => `${SLACK_TOOL}slack_${n}`);

const findSlackItem = async (id) => (await readJsonFile('slack.json', { items: [] })).items.find((i) => i.id === id);

const describeSlackItem = (item, t) => (t.channelId && t.threadTs
  ? `Ubicación exacta: channel_id=${t.channelId}, thread_ts=${t.threadTs}.`
  : `No tenés ids confiables: ubicá el mensaje vos con las herramientas de búsqueda/lectura de Slack (canal ${item.channel}, autor ${item.author}, aprox. ${item.ts || 'hoy'}) y usá sus ids reales. Nunca inventes ids.
Usá SOLO estas herramientas de Slack: slack_search_public_and_private, slack_search_channels, slack_read_thread, slack_read_channel, slack_read_user_profile. Las demás (incluida slack_search_public y slack_search_users) NO están habilitadas: no las llames.`);

const suggestSlackReply = async (id, instruction) => {
  const item = await findSlackItem(id);
  if (!item) throw new Error('Mensaje no encontrado: actualizá Slack');
  const t = slackTarget(item);
  // the thread is read by code (no tools, one turn); without a token the message alone is the context
  const thread = t.channelId && t.threadTs && (await direct.has('slack')) ? await direct.slack.threadText(t.channelId, t.threadTs).catch(() => '') : '';
  const prompt = `Sos ${CONFIG.user.name || 'el usuario'} (user id Slack ${SLACK_ME}) en Slack.
Mensaje de ${item.author} en ${item.channel}: "${item.text}".${thread ? `\nHilo (más viejo primero):\n<<<\n${thread}\n>>>` : ''}
Redactá una respuesta breve, natural, en español rioplatense y en primera persona, lista para enviar.${instruction ? `\nInstrucción mía para la respuesta: ${instruction}` : ''}
Devolvé ÚNICAMENTE el texto de la respuesta, sin comillas, sin explicaciones. No envíes nada ni crees borradores.`;
  const { text } = await runClaudeText(prompt, { maxTurns: 1 });
  return text;
};

const draftSlackReply = async (id, text) => {
  const item = await findSlackItem(id);
  if (!item) throw new Error('Mensaje no encontrado: actualizá Slack');
  const t = slackTarget(item);
  const known = Boolean(t.channelId && t.threadTs);
  const prompt = `Tu tarea: crear un BORRADOR (nunca enviar) de respuesta en Slack usando slack_send_message_draft. ${describeSlackItem(item, t)}
Contexto del mensaje al que se responde: de ${item.author} en ${item.channel}: "${item.text}".
Si el mensaje es parte de un hilo, el borrador debe ser una respuesta en ese hilo (thread_ts del hilo raíz). Texto EXACTO del borrador, sin modificarlo:
<<<
${text}
>>>
Si el borrador se creó, respondé la palabra OK seguida del canal y el thread_ts usados. Si no pudiste ubicar el mensaje con certeza o falló, respondé ERROR y el motivo; en ese caso no crees ningún borrador.`;
  const allowed = [`${SLACK_TOOL}slack_send_message_draft`, ...(known ? [] : SLACK_READ_TOOLS)];
  const { text: reply } = await runClaudeText(prompt, { allowed, maxTurns: known ? 6 : 12, timeoutMs: 150_000 });
  if (!/^\W*OK\b/i.test(reply)) throw new Error(`Slack no confirmó el borrador: ${reply.slice(0, 220)}`);
  return t.link;
};

// ------------------------------------------------------------------ Metrics: time invested and cycle times

const loadMetrics = async (days) => {
  const range = rangeFor(days);
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const warnings = [];
  const guard = (name, p) => p.catch((e) => { warnings.push(`${name}: ${e.message}`); return []; });
  const mergedPrs = async () => {
    const login = (await ghExec(['api', 'user', '--jq', '.login'])).trim();
    const query = `query {
      merged: search(query: "is:pr author:${login} is:merged merged:>=${day(range.from)}", type: ISSUE, first: 100) { issueCount nodes { ... on PullRequest {
        number title url createdAt mergedAt additions deletions repository { nameWithOwner } reviews(first: 30) { nodes { state submittedAt author { login } } } } } }
      reviewed: search(query: "is:pr reviewed-by:${login} -author:${login} updated:>=${day(range.from)}", type: ISSUE, first: 100) { nodes { ... on PullRequest {
        number repository { nameWithOwner } reviews(last: 30) { nodes { submittedAt author { login } } } } } }
      open: search(query: "is:pr is:open author:${login}", type: ISSUE, first: 50) { nodes { ... on PullRequest { number title url createdAt isDraft repository { nameWithOwner } } } }
    }`;
    const d = JSON.parse(await ghExec(['api', 'graphql', '-f', `query=${query}`])).data;
    const human = (who) => who && who !== login && who !== 'github-actions' && !who.endsWith('[bot]') && !/^(claude|codex|copilot)/i.test(who);
    const list = (d.merged.nodes || []).filter((n) => n.number && n.mergedAt).map((n) => {
      const mine = n.reviews.nodes.filter((r) => human(r.author?.login));
      return {
        repo: n.repository.nameWithOwner, number: n.number, title: n.title, url: n.url, createdAt: n.createdAt, mergedAt: n.mergedAt,
        additions: n.additions, deletions: n.deletions, reviewCount: mine.length,
        changeRequests: mine.filter((r) => r.state === 'CHANGES_REQUESTED').length,
        firstReviewAt: mine.map((r) => r.submittedAt).sort()[0] || null,
      };
    });
    const given = (d.reviewed.nodes || []).filter((n) => n.number).flatMap((n) => n.reviews.nodes
      .filter((r) => r.author?.login === login && Date.parse(r.submittedAt) >= range.from)
      .map((r) => ({ repo: n.repository.nameWithOwner, number: n.number, submittedAt: r.submittedAt })));
    const open = (d.open.nodes || []).filter((n) => n.number).map((n) => ({ repo: n.repository.nameWithOwner, number: n.number, title: n.title, url: n.url, createdAt: n.createdAt, draft: n.isDraft }));
    return Object.assign(list, { total: d.merged.issueCount, given, open });
  };
  const jiraOn = await direct.has('jira');
  const [prs, tasks, wipTasks, entries] = await Promise.all([
    guard('GitHub', mergedPrs()),
    guard('Jira', jiraOn ? direct.jira.resolvedSince(day(range.from)) : Promise.resolve([])),
    guard('Jira (en curso)', jiraOn ? direct.jira.inProgress() : Promise.resolve([])),
    guard('Tiempo', timeSource().entries(range.from, range.to)),
  ]);
  // WIP counts what belongs to the active sprint: assigned to it, or due inside its dates
  const cachedItems = (await jiraCache({ items: [] })).items || [];
  const sprint = [...wipTasks, ...cachedItems].map((i) => i.sprint).find((sp) => sp?.state === 'active') || null;
  const inSprint = (t) => t.sprint?.state === 'active' || (sprint && t.due && Date.parse(t.due) >= Date.parse(sprint.start || 0) && Date.parse(t.due) <= Date.parse(sprint.end || 8.64e15) + 86_400_000);
  const sprintWip = sprint ? wipTasks.filter(inSprint) : wipTasks;
  return { ...buildMetrics({ range, entries, prs, prsTotal: prs.total, tasks, ticketPattern: CONFIG.jira.ticketPattern,
    reviewsGiven: prs.given || [], openPrs: prs.open || [], wipTasks: sprintWip, wipSprint: sprint?.name || '', workweek: loadConfig().workweek }), warnings };
};

// Weekly history (12 weeks by default): hours, merged PRs and closed tasks over time. Slow, so cached.
const trendsCache = new Map();
const loadTrends = async (weeksParam, force = false) => {
  const weeks = weeksFor(weeksParam);
  const workweek = loadConfig().workweek; // read per call: edited from Config without restarting
  const cacheKey = `${weeks.length}:${JSON.stringify(workweek)}`;
  const hit = trendsCache.get(cacheKey);
  if (!force && hit && Date.now() - hit.at < 10 * 60_000) return hit.data;
  const from = weeks[0].from; const to = weeks[weeks.length - 1].to;
  const warnings = [];
  const guard = (name, p) => p.catch((e) => { warnings.push(`${name}: ${e.message}`); return []; });
  const mergedPrs = async () => {
    const login = (await ghExec(['api', 'user', '--jq', '.login'])).trim();
    // one search per week (100 PRs max each) keeps the history exact beyond a single page
    const query = `query { ${weeks.map((w, i) => `w${i}: search(query: "is:pr author:${login} is:merged merged:${dayStr(w.from)}..${dayStr(w.to)}", type: ISSUE, first: 100) { nodes { ... on PullRequest { createdAt mergedAt } } }`).join('\n')} }`;
    const d = JSON.parse(await ghExec(['api', 'graphql', '-f', `query=${query}`])).data;
    return weeks.flatMap((_, i) => (d[`w${i}`]?.nodes || []).filter((n) => n.mergedAt));
  };
  const [prs, tasks, entries] = await Promise.all([
    guard('GitHub', mergedPrs()),
    guard('Jira', (await direct.has('jira')) ? direct.jira.resolvedSince(dayStr(from), 4) : Promise.resolve([])),
    guard('Tiempo', timeSource().entriesBetween(from, to)),
  ]);
  if (tasks.length >= 400) warnings.push('Jira: se muestran las últimas 400 tareas cerradas; las semanas más viejas pueden estar incompletas.');
  const data = { ...buildTrends({ weeks, entries, prs, tasks, workweek }), warnings };
  trendsCache.set(cacheKey, { at: Date.now(), data });
  return data;
};

// ------------------------------------------------------------------ Summary: standup / weekly

const summaryCache = new Map();
const loadSummary = async (kind, force) => {
  const w = windowFor(kind);
  const hit = summaryCache.get(w.kind);
  if (!force && hit && Date.now() - hit.at < 2 * 60_000) return hit.data;
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const warnings = [];
  const guard = (name, p) => p.catch((e) => { warnings.push(`${name}: ${e.message}`); return []; });
  const github = async () => {
    const login = (await ghExec(['api', 'user', '--jq', '.login'])).trim();
    const pr = `... on PullRequest { number title url createdAt mergedAt updatedAt isDraft additions deletions author { login } repository { nameWithOwner }`;
    const query = `query {
      merged: search(query: "is:pr author:${login} is:merged merged:>=${day(w.from)}", type: ISSUE, first: 50) { nodes { ${pr} } } }
      reviewed: search(query: "is:pr reviewed-by:${login} -author:${login} updated:>=${day(w.from)}", type: ISSUE, first: 50) { nodes { ${pr}
        reviews(last: 20) { nodes { submittedAt author { login } } } } } }
      open: search(query: "is:pr is:open author:${login}", type: ISSUE, first: 30) { nodes { ${pr} } } }
      requested: search(query: "is:pr is:open review-requested:${login}", type: ISSUE, first: 30) { nodes { ${pr} } } }
    }`;
    const d = JSON.parse(await ghExec(['api', 'graphql', '-f', `query=${query}`])).data;
    const repoOf = (n) => n.repository.nameWithOwner;
    const brief = (n) => ({ repo: repoOf(n), number: n.number, title: n.title, url: n.url, author: n.author?.login || '', draft: n.isDraft, updatedAt: n.updatedAt });
    return {
      open: d.open.nodes.filter((n) => n.number).map(brief),
      requested: d.requested.nodes.filter((n) => n.number).map(brief),
      merged: d.merged.nodes.filter((n) => n.number).map((n) => ({ repo: repoOf(n), number: n.number, title: n.title, url: n.url,
        createdAt: n.createdAt, mergedAt: n.mergedAt, additions: n.additions, deletions: n.deletions })),
      reviewed: d.reviewed.nodes.filter((n) => n.number).map((n) => ({ n, mine: n.reviews.nodes.filter((r) => r.author?.login === login
        && Date.parse(r.submittedAt) >= w.from && Date.parse(r.submittedAt) <= w.to).map((r) => r.submittedAt).sort().pop() }))
        .filter((x) => x.mine).map(({ n, mine }) => ({ repo: repoOf(n), number: n.number, title: n.title, url: n.url, author: n.author?.login || '', reviewedAt: mine })),
    };
  };
  const hasJira = await direct.has('jira');
  const [gh, tasks, open, entries] = await Promise.all([
    github().catch((e) => { warnings.push(`GitHub: ${e.message}`); return { merged: [], reviewed: [], open: [], requested: [] }; }),
    guard('Jira', hasJira ? direct.jira.changedByMe(w.from, w.to) : Promise.resolve([])),
    guard('Jira (abiertas)', hasJira ? direct.jira.open() : Promise.resolve([])),
    guard('Tiempo', timeSource().entries(w.from, w.to)),
  ]);
  const data = { ...buildSummary({ window: w, merged: gh.merged, reviewed: gh.reviewed, tasks, open, openPrs: gh.open, reviewRequests: gh.requested, entries, ticketPattern: CONFIG.jira.ticketPattern }), warnings };
  data.markdown = toMarkdown(data);
  data.script = toScript(data);
  data.scriptSections = scriptSections(data);
  summaryCache.set(w.kind, { at: Date.now(), data });
  return data;
};

// ------------------------------------------------------------------- Usage

const runCcusage = (cmd) => new Promise((resolve, reject) => {
  execFile('npx', ['ccusage', cmd, '--json'], { cwd: HOME, maxBuffer: 4 * 1024 * 1024, timeout: 30_000 }, (err, out) => {
    if (err) return reject(err);
    try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
  });
});

// Plan limits come from the statusline JSON that scripts/claude-statusline.mjs saves per session.
// Each session reports what its last API response said: within a window usage only grows, so the
// newest snapshot wins (a manual/gifted reset lowers usage without changing resets_at, so max() would stick).
const CLAUDE_STATUS_DIR = path.join(CONFIG_DIR, 'claude-status');
const loadClaudeLimits = async () => {
  const files = await fsp.readdir(CLAUDE_STATUS_DIR).catch(() => []);
  const now = Date.now();
  const snaps = [];
  for (const f of files.filter((x) => x.endsWith('.json'))) {
    const file = path.join(CLAUDE_STATUS_DIR, f);
    const snap = await fsp.readFile(file, 'utf8').then(JSON.parse).catch(() => null);
    if (!snap) continue;
    if (now - snap.at > 2 * DAY_MS) { fsp.rm(file, { force: true }).catch(() => {}); continue; }
    snaps.push(snap);
  }
  const windowOf = (key) => {
    const live = snaps.map((s) => ({ ...s.rateLimits?.[key], at: s.rateLimitsAt ?? s.at })).filter((w) => w.resets_at && w.resets_at * 1000 > now);
    if (!live.length) return null;
    const latestReset = Math.max(...live.map((w) => w.resets_at));
    const same = live.filter((w) => w.resets_at === latestReset);
    const newest = same.reduce((a, b) => (b.at > a.at ? b : a));
    return { usedPct: Number(newest.used_percentage) || 0, resetsAt: new Date(latestReset * 1000).toISOString(),
      reportedAt: new Date(newest.at || now).toISOString() };
  };
  const sessions = snaps.filter((s) => now - s.at < 15 * 60_000).sort((a, b) => b.at - a.at).map((s) => ({
    id: s.session, model: s.model, project: s.cwd ? path.basename(s.cwd) : '', at: new Date(s.at).toISOString(),
    costUsd: s.cost?.total_cost_usd ?? null, contextPct: s.context?.used_percentage ?? null,
    linesAdded: s.cost?.total_lines_added ?? null, linesRemoved: s.cost?.total_lines_removed ?? null,
  }));
  const newest = snaps.length ? Math.max(...snaps.map((s) => s.at)) : 0;
  return { fiveHour: windowOf('five_hour'), sevenDay: windowOf('seven_day'), sessions,
    reportedAt: newest ? new Date(newest).toISOString() : null, stale: !newest || now - newest > 15 * 60_000 };
};

const loadUsage = async () => {
  const limits = await loadClaudeLimits();
  const [blocks, weekly] = await Promise.all([runCcusage('blocks'), runCcusage('weekly')]).catch(() => [{ blocks: [] }, { weekly: [] }]);
  const activeBlock = (blocks.blocks || []).find((b) => b.isActive) || null;
  const now = new Date();
  const daysToMonday = now.getDay() === 0 ? 6 : now.getDay() - 1;
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysToMonday);
  const mondayStr = monday.toISOString().slice(0, 10);
  const weekCost = (weekly.weekly || []).filter((w) => w.period >= mondayStr).reduce((acc, w) => acc + (w.totalCost || 0), 0);
  return {
    block: activeBlock ? {
      cost: activeBlock.costUSD,
      burnRate: activeBlock.burnRate?.costPerHour || 0,
      remainingMinutes: activeBlock.projection?.remainingMinutes || 0,
      projectedCost: activeBlock.projection?.totalCost || 0,
      startTime: activeBlock.startTime,
      endTime: activeBlock.endTime,
    } : null,
    week: { cost: weekCost, since: mondayStr },
    limits,
    fetchedAt: new Date().toISOString(),
  };
};

// ------------------------------------------------------------------- Jira

const JIRA_SITE = CONFIG.jira.site;
const JIRA_KEY_RE = /^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/;
const jiraState = { running: false, error: null, errorCode: null, resetAt: null };
const refreshJira = async ({ background = false } = {}) => {
  if (jiraState.running || !trackersOn().length) return;
  jiraState.running = true;
  try {
    // in the background Jira only runs when it has a token; Mirror always does
    const active = (await Promise.all(trackersOn().map(async (n) => (n === 'mirror' || !background || await direct.has('jira') ? n : null)))).filter(Boolean);
    if (!active.length) return;
    Object.assign(jiraState, { error: null, errorCode: null, resetAt: null });
    const prev = await readJiraCache({ items: [], next: null });
    const results = await Promise.allSettled(active.map((n) => (n === 'mirror' ? mirror().search() : direct.jira.search())));
    const failed = [];
    if (results.every((r) => r.status === 'rejected')) throw results[0].reason; // nothing new: keep the cache as it is
    let jiraItems = [];
    const items = [];
    results.forEach((r, i) => {
      const name = active[i];
      if (r.status === 'rejected') { failed.push({ name, error: r.reason }); items.push(...prev.items.filter((t) => t.provider === name)); return; } // keep what that tracker had
      const tagged = r.value.map((t) => ({ ...t, provider: name }));
      if (name === 'jira') jiraItems = tagged; else items.push(...tagged);
    });
    const board = jiraItems.length || !failed.some((f) => f.name === 'jira') ? await sprintBoard(jiraItems) : prev.board;
    items.push(...await withLanes(jiraItems, board));
    const partial = active.includes('mirror') ? mirror().warnings() : [];
    await writeJiraCache({ fetchedAt: new Date().toISOString(), items, board, next: prev.next });
    // si ya se consultó el próximo sprint, se actualiza junto con el resto (si no, quedan reasignaciones viejas)
    if (prev.next) await loadNextSprint().catch((e) => console.error('próximo sprint:', e.message));
    if (!failed.length && partial.length) {
      Object.assign(jiraState, { error: `Mirror: no se pudieron leer ${partial.length} proyecto(s) (${partial.slice(0, 2).join(' · ')})`, errorCode: 'mirror_partial', resetAt: null });
    }
    if (failed.length) {
      const [{ name, error }] = failed;
      Object.assign(jiraState, { error: error.code ? error.message : `No se pudo actualizar ${TRACKER_NAME[name]}. Reintentá la consulta.`,
        errorCode: error.code || 'jira_refresh_failed', resetAt: error.resetAt || null });
    }
  } catch (e) {
    Object.assign(jiraState, { error: e.code ? e.message : 'No se pudo actualizar las tareas. Reintentá la consulta.',
      errorCode: e.code || 'jira_refresh_failed', resetAt: e.resetAt || null });
  } finally { jiraState.running = false; }
};

// Board of the active sprint (columns + swimlanes), shown as Jira shows it
const sprintBoard = async (items) => {
  const boardId = items.find((i) => i.sprint?.state === 'active' && i.sprint.boardId)?.sprint.boardId;
  if (!boardId) return null;
  try {
    const board = await direct.jira.boardLayout(boardId);
    return { ...board, swimlanes: board.swimlanes.length ? board.swimlanes : [{ name: 'Todas', query: '' }] };
  } catch { return null; }
};
const withLanes = async (items, board, inSprint = (i) => i.sprint?.state === 'active' || i.viaParent) => {
  if (!board) return items;
  const keys = items.filter(inSprint).map((i) => i.key);
  const lanes = await direct.jira.assignLanes(keys, board.swimlanes);
  return items.map((i) => (lanes.has(i.key) ? { ...i, lane: lanes.get(i.key) } : i));
};

// On demand only: the next sprint is not part of the background refresh
const jiraNextSprint = async (cache) => {
  if (!(await direct.has('jira'))) throw Object.assign(new Error('El próximo sprint requiere el token de Jira en el Keychain.'), { code: 'token_missing', status: 503 });
  const boards = [...new Set(cache.items.filter((i) => i.provider === 'jira' && i.sprint?.state === 'active' && i.sprint.boardId).map((i) => i.sprint.boardId))];
  const found = await direct.jira.nextSprint(boards);
  return { ...found, items: await withLanes(found.items, cache.board, () => true) };
};
// every enabled tracker contributes its next sprint; one failing does not hide the other
const loadNextSprint = async () => {
  const on = trackersOn();
  const cache = await readJiraCache({ fetchedAt: null, items: [] });
  const results = await Promise.allSettled(on.map((n) => (n === 'mirror' ? mirror().nextSprint() : jiraNextSprint(cache))));
  const ok = results.map((r, i) => (r.status === 'fulfilled' ? { name: on[i], ...r.value } : null)).filter(Boolean);
  if (!ok.length) throw results.find((r) => r.status === 'rejected')?.reason || new Error('No hay un tracker activo.');
  const next = { sprint: ok.find((r) => r.sprint)?.sprint || null, items: ok.flatMap((r) => r.items.map((t) => ({ ...t, provider: r.name }))), fetchedAt: new Date().toISOString() };
  await writeJiraCache({ ...cache, next });
  return next;
};

const OFF = { fetchedAt: null, items: [], running: false, error: null, errorCode: null, resetAt: null, source: 'disabled', disabled: true };
const jiraCache = (fallback) => readJiraCache(fallback);
const loadJira = async () => (!trackersOn().length ? { ...OFF, next: null, board: null } : { ...(await readJiraCache({ fetchedAt: null, items: [] })), ...jiraState,
  providers: trackersOn(), provider: trackersOn()[0], source: trackersOn().includes('mirror') || (await direct.has('jira')) ? 'api' : 'claude' });

const assertJiraKey = (key) => {
  if (!JIRA_KEY_RE.test(String(key))) throw new Error('Clave de Jira inválida');
  return String(key);
};

const ACCOUNT_RE = /^[\w:-]{10,128}$/;
const commentJira = async (key, text, mentions = []) => {
  const issue = assertJiraKey(key);
  if ((await providerOf(issue)) === 'mirror') return mirror().comment(issue, text); // Mirror has no @mentions here
  const valid = (Array.isArray(mentions) ? mentions : []).filter((m) => ACCOUNT_RE.test(String(m?.accountId || '')))
    .slice(0, 5).map((m) => ({ accountId: String(m.accountId), name: String(m.name || '').slice(0, 80) }));
  await direct.jira.comment(issue, text, valid);
};

const listJiraTransitions = async (key) => {
  const issue = assertJiraKey(key);
  return (await providerOf(issue)) === 'mirror' ? mirror().transitions(issue) : direct.jira.transitions(issue);
};

const transitionJira = async (key, id, name) => {
  const issue = assertJiraKey(key);
  if ((await providerOf(issue)) === 'mirror') {
    if (!/^[0-9a-f-]{36}$/i.test(String(id))) throw new Error('Transición inválida');
    return mirror().transition(issue, id);
  }
  if (!/^\d+$/.test(String(id))) throw new Error('Transición inválida');
  await direct.jira.transition(issue, id);
};

// Explicit user action only: posts as the user, then hides the answered item
const sendSlackReply = async (id, text) => {
  const item = await findSlackItem(id);
  if (!item) throw new Error('Mensaje no encontrado: actualizá Slack');
  const t = slackTarget(item);
  if (!t.channelId || !t.ts) throw new Error('El mensaje no tiene ids de Slack confiables. Actualizá Slack y reintentá.');
  const inThread = item.kind !== 'dm' || item.threaded;
  const sent = await direct.slack.send({ channelId: t.channelId, threadTs: inThread ? t.threadTs : null, text });
  const dismissed = await readJsonFile('dismissed.json', []);
  await writeJsonFile('dismissed.json', [...new Set([...dismissed, id])]);
  return sent.link || t.link;
};

const loadSlack = async () => {
  if (!providerOn('slack')) return { ...OFF, lastBulk: 0 };
  const cache = await readJsonFile('slack.json', { fetchedAt: null, items: [] });
  const dismissed = new Set(await readJsonFile('dismissed.json', []));
  const bulk = await readJsonFile('dismissed-bulk.json', null);
  return { ...cache, lastBulk: Array.isArray(bulk?.ids) ? bulk.ids.length : 0, items: cache.items.filter((i) => !dismissed.has(i.id)).map((i) => ({ ...i, permalink: /^https:\/\/[\w.-]+\/archives\/[CDG][A-Z0-9]{8,}\/p\d{16}/.test(i.permalink || '') && !String(i.permalink).includes('000000') ? i.permalink : '' })), ...slackState,
    source: (await direct.has('slack')) ? 'api' : 'claude' };
};

// ------------------------------------------------------------------ Links

// ⌘K quick access: `links` in the user config
const loadLinks = async () => {
  const links = CONFIG.links;
  return (Array.isArray(links) ? links : [])
    .filter((l) => l && typeof l.name === 'string' && /^https?:\/\//.test(String(l.url)))
    .map(({ name, url, icon = '↗', group = '' }) => ({ name: name.slice(0, 80), url: String(url), icon: String(icon).slice(0, 2), group: String(group).slice(0, 30) }));
};

// ----------------------------------------------------------------- router

const guardPost = (req) => {
  const origin = req.headers.origin;
  const okOrigin = !origin || origin === `http://127.0.0.1:${PORT}` || origin === `http://localhost:${PORT}`;
  return okOrigin && req.headers['x-cockpit'] === '1';
};

const serveStatic = async (req, res, pathname) => {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.join(ROOT, 'public', rel);
  if (!file.startsWith(path.join(ROOT, 'public'))) return json(res, { error: 'not found' }, 404);
  try {
    const data = await fsp.readFile(file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(data);
  } catch {
    json(res, { error: 'not found' }, 404);
  }
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = url.pathname;
  try {
    if (req.method === 'POST' && !guardPost(req)) return json(res, { error: 'forbidden' }, 403);

    if (req.method === 'GET' && p === '/api/dev/events') return liveReload.connect(req, res);
    if (req.method === 'GET' && p === '/api/workspaces') return json(res, { repos: await listRepos() });
    if (req.method === 'GET' && p === '/api/threads') {
      const all = await scanThreads(Number(url.searchParams.get('days') ?? 14), 'all');
      return json(res, { threads: all.filter((t) => !t.archived), archivedThreads: all.filter((t) => t.archived) });
    }
    const threadAction = p.match(/^\/api\/threads\/([^/]+)\/(archive|restore|delete)$/);
    if (req.method === 'POST' && threadAction) {
      const body = await readBody(req);
      const result = await threadLifecycle.change(threadAction[1], threadAction[2], body.confirm);
      if (result.status === 'deleted') {
        metaCache.delete(result.file);
        hayCache.delete(result.id);
        idToFile.delete(result.id);
        indexDirty = true;
        await saveIndex();
      }
      return json(res, { ok: true, id: result.id, status: result.status });
    }
    if (req.method === 'GET' && p === '/api/search') return json(res, { hits: await searchThreads(url.searchParams.get('q') || '', Number(url.searchParams.get('days') ?? 365), url.searchParams.get('visibility') === 'archived' ? 'archived' : 'active') });
    if (req.method === 'GET' && p.startsWith('/api/threads/')) {
      const messages = await loadTranscript(p.split('/')[3]);
      return messages ? json(res, { messages }) : json(res, { error: 'not found' }, 404);
    }
    if (req.method === 'POST' && p === '/api/run') return await handleRun(req, res);
    if (req.method === 'POST' && p === '/api/stop') return await handleStop(req, res);
    if (req.method === 'GET' && p === '/api/commands') return json(res, { commands: await scanCommands(resolveCwd(url.searchParams.get('cwd'))) });
    if (req.method === 'GET' && p === '/api/git-branch') return json(res, { git: await gitBranch(resolveCwd(url.searchParams.get('cwd'))) });
    if (req.method === 'GET' && p === '/api/server-status') return json(res, await serverStatus());
    if (req.method === 'POST' && p === '/api/server-restart') {
      const st = await serverStatus();
      if (!st.canRestart) return json(res, { error: 'devtower no corre como servicio: reiniciá con npm run down && npm run up' }, 409);
      json(res, { ok: true });
      setTimeout(restartServer, 200);
      return;
    }
    if (req.method === 'GET' && p === '/api/files') return json(res, { files: await searchFiles(resolveCwd(url.searchParams.get('cwd')), url.searchParams.get('q') || '') });
    if (req.method === 'POST' && p === '/api/rename') {
      const { id, title } = await readBody(req);
      await renameThread(String(id), title);
      metaCache.clear();
      return json(res, { ok: true });
    }
    if (req.method === 'GET' && p === '/api/prs') return json(res, await loadPrs(url.searchParams.get('refresh') === '1'));
    if (req.method === 'GET' && p === '/api/slack') return json(res, await loadSlack());
    if (req.method === 'GET' && p === '/api/cases') return json(res, await listCases());
    if (req.method === 'POST' && p === '/api/cases/run') {
      if (caseState.running || batchRunning) return json(res, { error: 'Ya hay un análisis en curso' }, 409);
      runBatch(loadConfig().cases.maxPerRun).catch((e) => console.error('casos:', e.message));
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/cases/process') {
      const { id } = await readBody(req);
      startCase(String(id));
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/cases/answer') {
      const { id, answers, note } = await readBody(req);
      const clean = Object.fromEntries(Object.entries(answers && typeof answers === 'object' ? answers : {}).slice(0, 10).map(([k, v]) => [String(k).slice(0, 20), String(v).slice(0, 1000)]).filter(([, v]) => v.trim()));
      await mutateCases((store) => {
        if (!store[id]) throw Object.assign(new Error('Caso no encontrado'), { status: 404 });
        Object.assign(store[id], { answers: { ...(store[id].answers || {}), ...clean }, note: String(note || '').slice(0, 800), status: 'new', failedAt: undefined, refinedAt: new Date().toISOString() });
        return { store };
      });
      startCase(String(id));
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/cases/act') {
      const { id, index, text } = await readBody(req);
      await actOnCase(String(id), Number(index), text);
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/cases/dismiss') {
      const body = await readBody(req);
      const { id } = body;
      await mutateCases((store) => { if (store[id]) Object.assign(store[id], { status: body.status === 'done' ? 'done' : 'dismissed', doneAction: body.status === 'done' ? String(body.label || 'Hecho').slice(0, 60) : undefined, closedAt: new Date().toISOString() }); return { store }; });
      return json(res, { ok: true });
    }
    if (req.method === 'GET' && p === '/api/gmail') return json(res, await loadGmail());
    if (req.method === 'POST' && p === '/api/gmail/refresh') { refreshGmail(); return json(res, { ok: true }); }
    if (req.method === 'POST' && p === '/api/google/config') {
      const body = await readBody(req);
      await gmail.configure(body.clientId, body.clientSecret);
      return json(res, { url: await gmail.authUrl(`http://127.0.0.1:${PORT}/api/google/callback`) });
    }
    if (req.method === 'POST' && p === '/api/google/connect') return json(res, { url: await gmail.authUrl(`http://127.0.0.1:${PORT}/api/google/callback`) });
    if (req.method === 'GET' && p === '/api/google/callback') {
      const done = (msg) => { res.writeHead(302, { location: `/?google=${encodeURIComponent(msg)}#view=settings` }); res.end(); };
      if (url.searchParams.get('error')) return done(`error:${url.searchParams.get('error')}`);
      try { const { email } = await gmail.finish(String(url.searchParams.get('code') || ''), String(url.searchParams.get('state') || '')); refreshGmail(); return done(`ok:${email}`); }
      catch (error) { return done(`error:${error.message}`); }
    }
    if (req.method === 'POST' && p === '/api/gmail/mute') {
      const email = String((await readBody(req)).email || '').trim().toLowerCase();
      if (!/^[\w.+-]+@[\w.-]+$/.test(email)) return json(res, { error: 'Remitente inválido' }, 400);
      const current = loadConfig().gmail.excludeSenders;
      await settings.save({ gmail: { excludeSenders: [...new Set([...current, email])] } });
      const cache = await readJsonFile('gmail.json', { items: [] });
      await writeJsonFile('gmail.json', { ...cache, items: cache.items.filter((i) => i.email !== email) });
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/gmail/imap') {
      const body = await readBody(req);
      const { email } = await gmailImap.configure(body.email, body.password);
      refreshGmail();
      return json(res, { email });
    }
    if (req.method === 'POST' && p === '/api/google/unlink') { await Promise.all([gmail.unlink(), gmailImap.unlink()]); await writeJsonFile('gmail.json', { fetchedAt: null, items: [] }); return json(res, { ok: true }); }
    if (req.method === 'POST' && p === '/api/slack/refresh') {
      refreshSlack();
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/slack/suggest') {
      const { id, instruction } = await readBody(req);
      return json(res, { text: await suggestSlackReply(String(id), String(instruction || '').slice(0, 500)) });
    }
    if (req.method === 'POST' && p === '/api/slack/send') {
      const { id, text } = await readBody(req);
      const body = String(text || '').trim();
      if (body === '' || body.length > 4000) return json(res, { error: 'El texto debe tener entre 1 y 4000 caracteres' }, 400);
      return json(res, { ok: true, link: await sendSlackReply(String(id), body) });
    }
    if (req.method === 'POST' && p === '/api/slack/draft') {
      const { id, text } = await readBody(req);
      const body = String(text || '').trim();
      if (body === '' || body.length > 4000) return json(res, { error: 'El texto debe tener entre 1 y 4000 caracteres' }, 400);
      return json(res, { ok: true, link: await draftSlackReply(String(id), body) });
    }
    if (req.method === 'POST' && p === '/api/deploy-check') return json(res, await deployCheck((await readBody(req)).key));
    if (req.method === 'GET' && p === '/api/metrics/trends') return json(res, await loadTrends(Number(url.searchParams.get('weeks')), url.searchParams.get('refresh') === '1'));
    if (req.method === 'GET' && p === '/api/metrics') return json(res, await loadMetrics(Number(url.searchParams.get('days'))));
    if (req.method === 'GET' && p === '/api/health') return json(res, await loadHealth(url.searchParams.get('refresh') === '1'));
    if (req.method === 'GET' && p === '/api/summary') return json(res, await loadSummary(['week', 'daily'].includes(url.searchParams.get('kind')) ? url.searchParams.get('kind') : 'standup', url.searchParams.get('refresh') === '1'));
    if (req.method === 'GET' && p === '/api/notifications') return json(res, await notifier.list());
    if (req.method === 'POST' && p === '/api/notifications/read') {
      const { ids } = await readBody(req);
      await notifier.markRead(ids === 'all' ? 'all' : (Array.isArray(ids) ? ids.map(String).slice(0, 200) : []));
      return json(res, await notifier.list());
    }
    if (req.method === 'POST' && p === '/api/notifications/test') return json(res, await notifier.test());
    if (req.method === 'GET' && p === '/api/time') return json(res, await timelog.status());
    if (req.method === 'GET' && p === '/api/time/entries') {
      const days = [7, 28, 90].includes(Number(url.searchParams.get('days'))) ? Number(url.searchParams.get('days')) : 7;
      return json(res, { entries: await timelog.entries(rangeFor(days).from, Date.now()) });
    }
    if (req.method === 'GET' && p === '/api/time/suggestions') {
      const { from } = rangeFor(7);
      return json(res, { suggestions: buildSuggestions({ prompts: await promptsSince(from), busy: await timelog.busy() }) });
    }
    if (req.method === 'POST' && p.startsWith('/api/time/')) {
      const body = await readBody(req);
      let result;
      if (p === '/api/time/start') result = { running: body.key ? await timelog.startTask(await findTask(body.key)) : await timelog.start(body) };
      else if (p === '/api/time/stop') { await timelog.stop(); result = { ok: true }; }
      else if (p === '/api/time/entries') result = { entry: await timelog.save(body) };
      else if (p === '/api/time/dismiss') { await timelog.dismiss(body); result = { ok: true }; }
      else if (p === '/api/time/entries/delete') { await timelog.remove(String(body.id)); result = { ok: true }; }
      else return json(res, { error: 'No existe' }, 404);
      summaryCache.clear(); trendsCache.clear(); // both include hours
      return json(res, result);
    }
    if (req.method === 'GET' && p === '/api/clockify') return json(res, await clockify.status());
    if (req.method === 'POST' && p === '/api/clockify/start') {
      const body = await readBody(req);
      return json(res, { running: body.key ? await startTaskTimer(body.key) : await clockify.start(clockifyEntry(body)) });
    }
    if (req.method === 'POST' && p === '/api/clockify/stop') { await clockify.stop(); return json(res, { ok: true }); }
    if (req.method === 'GET' && p === '/api/settings') return json(res, { ...(await settings.status()), google: await mail.status() });
    if (req.method === 'POST' && p === '/api/settings') {
      const config = await settings.save(await readBody(req));
      return json(res, { config, restart: restartSoon() });
    }
    if (req.method === 'POST' && p === '/api/settings/link') {
      const body = await readBody(req);
      const linked = await settings.link(body);
      return json(res, { ...linked, restart: body.name === 'jira' ? restartSoon() : 'none' });
    }
    if (req.method === 'POST' && p === '/api/settings/unlink') {
      await settings.unlink(String((await readBody(req)).name));
      return json(res, { ok: true });
    }
    if (req.method === 'GET' && p === '/api/settings/slack-manifest') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(await fsp.readFile(path.join(ROOT, 'docs', 'slack-manifest.json')));
    }
    if (req.method === 'GET' && p === '/api/settings/jira-suggest') return json(res, await settings.suggestJira());
    if (req.method === 'GET' && p === '/api/settings/repos') return json(res, { repos: await settings.repos(url.searchParams.get('org')) });
    if (req.method === 'GET' && p === '/config.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(`window.DEVTOWER = ${JSON.stringify(publicConfig(loadConfig()))};\n// a task links to the provider it came from (its own url); the template only covers bare keys found in threads, branches or PR titles\nwindow.ticketUrls = new Map();\nwindow.trk = () => window.DEVTOWER.trackerName || 'el tracker';\nwindow.ticketUrl = (k) => window.ticketUrls.get(k) || (window.DEVTOWER.ticketUrl || '').replace('{key}', encodeURIComponent(k));`);
    }
    if (req.method === 'GET' && p === '/api/links') return json(res, { links: await loadLinks() });
    if (req.method === 'GET' && p === '/api/usage') return json(res, await loadUsage());
    if (req.method === 'GET' && p === '/api/claude-limits') return json(res, await loadClaudeLimits());
    if (req.method === 'GET' && p === '/api/jira') return json(res, await loadJira());
    if (req.method === 'POST' && p === '/api/jira/refresh') {
      refreshJira();
      return json(res, { ok: true });
    }
    if (req.method === 'GET' && p === '/api/jira/issue') return json(res, await closeContext(url.searchParams.get('key')));
    if (req.method === 'GET' && p === '/api/jira/preview') {
      const key = assertJiraKey(url.searchParams.get('key'));
      if ((await providerOf(key)) === 'mirror') return json(res, { issue: await mirror().issue(key) });
      if (!(await direct.has('jira'))) return json(res, { error: 'La vista previa requiere el token de Jira (Config).' }, 503);
      return json(res, { issue: await direct.jira.issue(key, { comments: 20 }) });
    }
    if (req.method === 'POST' && p === '/api/jira/draft-close') {
      const { key, notes } = await readBody(req);
      return json(res, { text: await draftCloseComment(key, String(notes || '').slice(0, 4000)) });
    }
    if (req.method === 'POST' && p === '/api/jira/next') return json(res, { next: await loadNextSprint() });
    if (req.method === 'POST' && p === '/api/jira/comment') {
      const { key, text, mentions } = await readBody(req);
      const body = String(text || '').trim();
      if (body === '' || body.length > 8000) return json(res, { error: 'El comentario debe tener entre 1 y 8000 caracteres' }, 400);
      await commentJira(key, body, mentions);
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/jira/transitions') {
      const { key } = await readBody(req);
      return json(res, { transitions: await listJiraTransitions(key) });
    }
    if (req.method === 'POST' && p === '/api/jira/transition') {
      const { key, id, name } = await readBody(req);
      await transitionJira(key, id, name);
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/jira/sprint') {
      const key = assertJiraKey((await readBody(req)).key);
      if ((await providerOf(key)) === 'mirror') return json(res, { error: 'Mover una tarea de Mirror al sprint activo no está disponible desde devtower: hacelo en Mirror.' }, 409);
      if (!(await direct.has('jira'))) return json(res, { error: 'Requiere el token de Jira en el Keychain.' }, 503);
      const cache = await readJiraCache({ fetchedAt: null, items: [] });
      const sprint = cache.items.map((i) => i.sprint).find((sp) => sp?.state === 'active');
      if (!sprint) return json(res, { error: 'No hay un sprint activo.' }, 404);
      await direct.jira.addToSprint(sprint.id, key);
      const item = cache.items.find((i) => i.key === key);
      if (item) { item.sprint = sprint; await writeJiraCache(cache); }
      return json(res, { sprint });
    }
    if (req.method === 'POST' && p === '/api/slack/dismiss') {
      const { id } = await readBody(req);
      if (typeof id !== 'string' || !id) return json(res, { error: 'id requerido' }, 400);
      const dismissed = await readJsonFile('dismissed.json', []);
      await writeJsonFile('dismissed.json', [...new Set([...dismissed, id])]);
      await notifier.markRead([`slack:${id}`]); // también sale de pendientes en 🔔
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/slack/dismiss-all') {
      const dismissed = await readJsonFile('dismissed.json', []);
      const ids = (await loadSlack()).items.map((i) => i.id);
      if (!ids.length) return json(res, { ok: true, count: 0 });
      await writeJsonFile('dismissed.json', [...new Set([...dismissed, ...ids])]);
      await writeJsonFile('dismissed-bulk.json', { at: new Date().toISOString(), ids }); // only the latest bulk can be undone
      await notifier.markRead(ids.map((id) => `slack:${id}`));
      return json(res, { ok: true, count: ids.length });
    }
    if (req.method === 'POST' && p === '/api/slack/undo-dismiss') {
      const bulk = await readJsonFile('dismissed-bulk.json', null);
      const ids = new Set(Array.isArray(bulk?.ids) ? bulk.ids : []);
      if (!ids.size) return json(res, { error: 'No hay un descarte masivo para deshacer' }, 400);
      const dismissed = await readJsonFile('dismissed.json', []);
      await writeJsonFile('dismissed.json', dismissed.filter((id) => !ids.has(id)));
      await writeJsonFile('dismissed-bulk.json', null);
      return json(res, { ok: true, count: ids.size });
    }
    if (req.method === 'GET' && !p.startsWith('/api/')) return await serveStatic(req, res, p);
    json(res, { error: 'not found' }, 404);
  } catch (e) {
    if (!res.headersSent) json(res, { error: e.message, ...(e.code ? { code: e.code } : {}),
      ...(e.resetAt ? { resetAt: e.resetAt } : {}) }, e.status || 500);
    else res.end();
  }
});

server.on('close', () => liveReload.close());
server.listen(PORT, '127.0.0.1', () => console.log(`cockpit → http://127.0.0.1:${PORT}`));

// ------------------------------------------------------------------ Casos: pending items analyzed by Claude (read-only)

const caseState = { running: null };
let casesLock = Promise.resolve();
// serialized read-modify-write of cases.json: fn(store) → { store, result }
const mutateCases = (fn) => {
  const run = casesLock.then(async () => {
    const { store, result } = await fn(await readJsonFile('cases.json', {}));
    await writeJsonFile('cases.json', store);
    return result;
  });
  casesLock = run.catch(() => {});
  return run;
};
const syncCases = () => mutateCases(async (store) => ({ store: mergeCases(store, collectCases({
  slack: (await loadSlack()).items, gmail: (await loadGmail()).items, jira: (await jiraCache({ items: [] })).items || [],
})) }));

const CASE_TOOLS = ['Read', 'Grep', 'Glob', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git diff:*)', 'Bash(git status:*)', 'Bash(git branch:*)',
  'Bash(gh pr view:*)', 'Bash(gh pr diff:*)', 'Bash(gh pr checks:*)', 'Bash(gh run view:*)'];
// project (repo dir) a case belongs to: PR of the ticket → past threads of that ticket → most used repo of the Jira project → repo named in the text
const pickProject = async (c) => {
  const text = `${c.title} ${c.text}`;
  const keys = [...new Set(text.match(TICKET_RE) || [])];
  const prs = [...(prCache.data?.mine || []), ...(prCache.data?.toReview || [])];
  const pr = prs.find((p) => p.localDir && fs.existsSync(p.localDir) && keys.some((k) => `${p.title} ${p.branch}`.includes(k)));
  if (pr) return pr.localDir;
  const threads = await scanThreads(60, 'all').catch(() => []);
  const dirOf = (t) => (t.cwd && t.cwd !== HOME && t.cwd.startsWith(REPOS_DIR) && fs.existsSync(t.cwd) ? t.cwd : null);
  const byKey = threads.find((t) => dirOf(t) && keys.some((k) => t.tickets?.includes(k)));
  if (byKey) return dirOf(byKey);
  const prefix = keys[0]?.split('-')[0];
  if (prefix) {
    const count = new Map();
    for (const t of threads) if (dirOf(t) && t.tickets?.some((k) => k.startsWith(`${prefix}-`))) count.set(dirOf(t), (count.get(dirOf(t)) || 0) + 1);
    const top = [...count.entries()].sort((a, b) => b[1] - a[1])[0];
    if (top) return top[0];
  }
  const hay = text.toLowerCase();
  return (await listRepos()).find((dir) => path.basename(dir).length > 3 && hay.includes(path.basename(dir).toLowerCase())) || null;
};

const processCase = async (id) => {
  const c = await mutateCases((store) => {
    const found = store[id];
    if (!found) throw Object.assign(new Error('Caso no encontrado'), { status: 404 });
    if (Object.values(store).some((x) => x.status === 'processing')) throw Object.assign(new Error('Ya hay un caso en análisis'), { status: 409 });
    Object.assign(found, { status: 'processing', lastRunAt: new Date().toISOString(), runs: (found.runs || 0) + 1, error: undefined, failedAt: undefined });
    return { store, result: structuredClone(found) };
  });
  caseState.running = id;
  try {
    let context = '';
    if (c.source === 'gmail') context = await mail.threadText(c.ref).catch(() => '');
    if (c.source === 'jira' && (await direct.has('jira'))) {
      const j = await direct.jira.issue(c.ref, { comments: 8 }).catch(() => null);
      if (j) context = `${j.key} «${j.summary}» (${j.status}, ${j.priority}, ${j.type})${j.parent ? `\nTarea padre: ${j.parent.key} «${j.parent.summary}»` : ''}\nReportó: ${j.reporter?.name || '—'}\n\nDescripción:\n${j.description || '(sin descripción)'}${j.subtasks?.length ? `\n\nSubtareas:\n${j.subtasks.map((s) => `- ${s.key} ${s.summary} (${s.status})`).join('\n')}` : ''}${j.comments?.length ? `\n\nComentarios:\n${j.comments.map((m) => `${m.author}: ${m.text}`).join('\n')}` : ''}`;
    }
    const keys = [...new Set(`${c.title} ${c.text} ${context}`.match(TICKET_RE) || [])].filter((k) => k !== c.ref).slice(0, 3);
    const jira = (await direct.has('jira')) ? (await Promise.all(keys.map((k) => direct.jira.issue(k, { comments: 0 }).catch(() => null)))).filter(Boolean) : [];
    const project = await pickProject(c).catch(() => null);
    const cwd = [project, REPOS_DIR, HOME].find((d) => d && fs.existsSync(d));
    const { text } = await runClaudeText(buildPrompt(c, { userName: CONFIG.user.name, project: project ? path.basename(project) : '', context, jira: jira.map((j) => ({ key: j.key, summary: j.summary, status: j.status, assignee: j.assignee?.name, description: j.description })) }), {
      allowed: [...CASE_TOOLS, ...(c.source === 'slack' ? SLACK_READ_TOOLS : [])], disallowed: ['Edit', 'Write', 'NotebookEdit'], maxTurns: 14, timeoutMs: 5 * 60_000, cwd });
    const proposal = parseResult(text);
    await mutateCases((store) => { Object.assign(store[id], { status: 'ready', proposal, project: project ? path.basename(project) : '', projectDir: project || '', processedAt: new Date().toISOString(), note: undefined }); return { store }; });
  } catch (error) {
    await mutateCases((store) => { if (store[id]) Object.assign(store[id], { status: 'new', failedAt: new Date().toISOString(), error: error.message }); return { store }; });
  } finally { caseState.running = null; }
};

// analysis takes minutes: the request returns at once and the page polls /api/cases
const startCase = (id) => {
  if (caseState.running) throw Object.assign(new Error('Ya hay un caso en análisis'), { status: 409 });
  caseState.running = id;
  processCase(id).catch((e) => console.error('casos:', e.message)).finally(() => { caseState.running = null; });
};

// analyzes every case not reviewed yet, most urgent first; stops after two failures in a row (quota, network)
let batchRunning = false;
const runBatch = async (max) => {
  if (batchRunning || caseState.running) return 0;
  batchRunning = true;
  let done = 0;
  let failed = 0;
  try {
    await syncCases();
    while (done < max && failed < 2) {
      const next = nextToProcess(await readJsonFile('cases.json', {}), { manual: true });
      if (!next) break;
      await processCase(next.id).catch((e) => console.error('casos:', e.message));
      done++;
      failed = (await readJsonFile('cases.json', {}))[next.id]?.failedAt ? failed + 1 : 0;
    }
  } finally { batchRunning = false; }
  return done;
};

// daily run at cfg.at (cfg.timezone); if the app was off at that time it catches up once when it starts later that day
const localClock = (timeZone, at = Date.now()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hhmm: `${p.hour}:${p.minute}` };
};
const autoCases = async () => {
  const cfg = loadConfig().cases;
  if (!cfg?.auto) return;
  const { day, hhmm } = localClock(cfg.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone);
  const last = await readJsonFile('cases-run.json', {});
  if (hhmm < cfg.at || last.day === day) return;
  await writeJsonFile('cases-run.json', { day, startedAt: new Date().toISOString() });
  const n = await runBatch(cfg.maxPerRun);
  await writeJsonFile('cases-run.json', { day, startedAt: last.startedAt, finishedAt: new Date().toISOString(), analyzed: n });
};

const listCases = async () => {
  await syncCases();
  const cfg = loadConfig().cases;
  const cases = Object.values(await readJsonFile('cases.json', {})).filter((c) => c.status !== 'resolved' || Date.now() - Date.parse(c.closedAt || 0) < 86_400_000)
    .sort((a, b) => (a.sev ?? 3) - (b.sev ?? 3) || Date.parse(b.at || 0) - Date.parse(a.at || 0));
  return { cases, running: caseState.running || (batchRunning ? 'batch' : null), config: cfg, lastRun: await readJsonFile('cases-run.json', {}), gmail: (await mail.status()).linked };
};

const actOnCase = async (id, index, text) => {
  const store = await readJsonFile('cases.json', {});
  const c = store[id];
  const action = c?.proposal?.actions?.[index];
  if (!c || !action) throw Object.assign(new Error('Acción no encontrada'), { status: 404 });
  const body = String(text ?? action.text).trim();
  if (!body || body.length > 4000) throw Object.assign(new Error('El texto debe tener entre 1 y 4000 caracteres'), { status: 400 });
  if (action.type === 'comment') await commentJira(action.target, body);
  else if (c.source === 'slack') await sendSlackReply(c.ref, body);
  else throw Object.assign(new Error('Gmail es solo lectura: copiá el borrador y respondé desde Gmail.'), { status: 409 });
  await mutateCases((s) => { Object.assign(s[id], { status: 'done', closedAt: new Date().toISOString(), doneAction: action.label }); return { store: s }; });
};

// Background refresh: direct APIs and gh only, never Claude
const backgroundRefresh = () => Promise.allSettled([
  refreshJira({ background: true }), refreshSlack({ background: true }), refreshGmail(), loadPrs(true).then(() => loadHealth(true)),
]);
// Notifications: cheap checks every minute (2 Slack searches, 1 JQL, local thread scan)
const notifyCheck = async () => {
  const jobs = [scanThreads(1).then((list) => notifier.threads(list))];
  if (await direct.has('slack')) jobs.push(direct.slack.recent(Math.floor(Date.now() / 1000) - 15 * 60).then((m) => notifier.slack(m)));
  if (await direct.has('jira')) jobs.push(direct.jira.recentComments(15).then((c) => notifier.jira(c)));
  const results = await Promise.allSettled(jobs);
  results.filter((r) => r.status === 'rejected').forEach((r) => console.error('notify check:', r.reason?.message));
};

if (process.env.DEVTOWER_BACKGROUND !== '0') {
  setTimeout(backgroundRefresh, 3_000).unref();
  setInterval(backgroundRefresh, REFRESH_MS).unref();
  setTimeout(notifyCheck, 8_000).unref();
  setInterval(notifyCheck, 60_000).unref();
  setTimeout(() => setInterval(() => autoCases().catch((e) => console.error('casos:', e.message)), 90_000).unref(), 60_000).unref();
  setInterval(() => loadPrs(true).catch(() => {}), 2 * 60_000).unref();
}
