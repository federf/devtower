import { readSecret as storedSecret } from './secrets.js';

// Mirror (Bemmoly, self-hosted Jira replacement, behind the VPN) read-only client.
// Talks to its MCP endpoint over streamable HTTP with a personal token (secret "mirror",
// see secrets.js). Returns tasks in the same shape the Jira integration produces.

const STATUS_CATEGORY = { todo: 'new', in_progress: 'indeterminate', done: 'done' };
const PER_PROJECT = 50; // work_search_issues caps at 50 and has no paging

const fail = (message, code, status = 502) => Object.assign(new Error(message), { code, status });

// the response is either plain JSON or an SSE stream carrying one JSON-RPC message
const parseBody = (text, type) => {
  if (!String(type).includes('text/event-stream')) return JSON.parse(text);
  const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  return JSON.parse(data.at(-1) || 'null');
};

const CONCURRENCY = 3;       // requests in flight at once: a full refresh is dozens of calls
const MAX_RETRIES = 3;       // on 429, waiting Retry-After (or backing off) between tries
const REFERENCE_TTL = 10 * 60_000; // projects, statuses, sprints and members rarely change
const TASKS_TTL = 15_000;    // search and next sprint share one fetch

export const createMirror = ({ site = '', issueUrl = '', userName = '', fetchImpl = fetch, readSecret = storedSecret, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now() } = {}) => {
  const url = `${String(site).replace(/\/+$/, '')}/mcp`;
  let session = null;
  let seq = 0;

  const auth = async () => {
    if (!site) throw fail('Falta el sitio de Mirror en Config.', 'token_missing', 503);
    const secret = await readSecret('mirror');
    if (!secret) throw fail('Falta el token de Mirror: guardalo en Config.', 'token_missing', 503);
    return /^bearer /i.test(secret.password) ? secret.password : `Bearer ${secret.password}`;
  };

  // tiny semaphore so parallel callers never exceed CONCURRENCY requests
  let active = 0;
  const waiting = [];
  const slot = async () => { if (active >= CONCURRENCY) await new Promise((r) => waiting.push(r)); active++; };
  const release = () => { active--; waiting.shift()?.(); };

  const send = async (body, sessionId) => {
    try {
      return await fetchImpl(url, { method: 'POST', body: JSON.stringify(body), headers: {
        authorization: await auth(), 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}) }, signal: AbortSignal.timeout(20_000) });
    } catch (e) {
      if (e.code === 'token_missing') throw e;
      throw fail('No pude conectar con Mirror. ¿Estás en la VPN?', 'mirror_unreachable', 503);
    }
  };

  const post = async (body, sessionId) => {
    let res;
    await slot();
    try {
      for (let attempt = 0; ; attempt++) {
        res = await send(body, sessionId);
        if (res.status !== 429) break;
        if (attempt >= MAX_RETRIES) throw fail('Mirror limitó las consultas (429). Reintentá en un minuto.', 'mirror_rate_limited', 429);
        const wait = Number(res.headers.get('retry-after'));
        await sleep(Math.min(10_000, Number.isFinite(wait) && wait > 0 ? wait * 1000 : 1000 * 2 ** attempt));
      }
    } finally { release(); }
    if (res.status === 401 || res.status === 403) throw fail('Mirror rechazó el token. Generá uno nuevo y guardalo en Config.', 'mirror_auth');
    if (!res.ok) throw fail(`Mirror respondió ${res.status}.`, 'mirror_failed');
    return { res, text: await res.text() };
  };

  const open = async () => {
    const { res } = await post({ jsonrpc: '2.0', id: ++seq, method: 'initialize', params: {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'devtower', version: '1' } } });
    const id = res.headers.get('mcp-session-id') || '';
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, id).catch(() => {});
    return id;
  };

  // The server may name tools "work.list_projects" while clients show "work_list_projects":
  // resolve the real name from tools/list, comparing with every non-alphanumeric run as "_".
  let tools = null;
  const norm = (n) => String(n).replace(/[^a-zA-Z0-9]+/g, '_');
  const loadTools = async () => {
    if (!tools) {
      const { res, text } = await post({ jsonrpc: '2.0', id: ++seq, method: 'tools/list' }, session);
      const list = parseBody(text, res.headers.get('content-type'))?.result?.tools || [];
      tools = new Map(list.map((t) => [norm(t.name), t]));
    }
    return tools;
  };
  const realName = async (name) => (await loadTools()).get(norm(name))?.name || name;

  const rpc = async (name, args = {}, retry = true) => {
    session ??= await open();
    let reply;
    try { reply = await post({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name: await realName(name), arguments: args } }, session); } catch (e) {
      if (retry && e.code === 'mirror_failed') { session = null; tools = null; return rpc(name, args, false); } // expired session: reopen once
      throw e;
    }
    const { res, text } = reply;
    const msg = parseBody(text, res.headers.get('content-type'));
    const where = `${name}${args.key ? ` ${args.key}` : ''}`; // which call failed: the server's own messages say little
    if (msg?.error) throw fail(`Mirror (${where}): ${msg.error.message}`, 'mirror_failed');
    const out = msg?.result?.content?.map((c) => c.text || '').join('') || '';
    if (msg?.result?.isError) throw fail(`Mirror (${where}): ${out.slice(0, 200)}`, 'mirror_failed');
    try { return JSON.parse(out); } catch { return out; }
  };

  // results kept for a while, concurrent callers share the same in-flight promise; failures are not kept
  const memo = new Map();
  const cached = (key, ttl, fn) => {
    const hit = memo.get(key);
    if (hit && now() - hit.at < ttl) return hit.value;
    const value = fn();
    memo.set(key, { at: now(), value });
    value.catch(() => { if (memo.get(key)?.value === value) memo.delete(key); });
    return value;
  };
  const ref = (name, args) => cached(`${name}:${args.key ?? ''}`, REFERENCE_TTL, () => rpc(name, args));

  const projects = () => ref('work_list_projects', {});

  // Tasks are searched by the member's full name; Config may hold just "Federico", so resolve it against the members.
  let resolved = null;
  const memberName = async (list) => {
    if (resolved?.for === userName) return resolved.name;
    const all = (await Promise.all(list.map((p) => ref('work_list_members', { key: p.key }).catch(() => [])))).flat();
    const names = [...new Set(all.map((m) => m.name))];
    const want = userName.trim().toLowerCase();
    const hits = names.filter((n) => n.toLowerCase() === want);
    const found = hits.length ? hits : names.filter((n) => n.toLowerCase().includes(want));
    if (found.length !== 1) throw fail(found.length ? `"${userName}" coincide con varias personas de Mirror (${found.slice(0, 4).join(', ')}): poné tu nombre completo en Config → General.` : `No encontré a "${userName}" entre los miembros de Mirror: poné tu nombre completo en Config → General.`, 'mirror_no_user', 400);
    resolved = { for: userName, name: found[0] };
    return found[0];
  };

  let warnings = [];
  // every task of mine, whatever its status or sprint, as Jira-shaped items
  const mineAll = () => cached('mine', TASKS_TTL, loadMine);
  const loadMine = async () => {
    if (!userName) throw fail('Falta tu nombre en Config → General: Mirror asigna tareas por nombre.', 'mirror_no_user', 400);
    const list = await projects();
    const me = await memberName(list);
    const quote = (v) => `"${String(v).replace(/["\\]/g, '')}"`;
    const skipped = [];
    const perProject = await Promise.all(list.map(async (p) => { try {
      // only active and future sprints matter (some projects have hundreds of closed ones); a future sprint already over is stale
      const [statuses, current, upcoming] = await Promise.all([ref('work_list_statuses', { key: p.key }),
        ref('work_list_sprints', { key: p.key, state: 'active' }), ref('work_list_sprints', { key: p.key, state: 'future' })]);
      const sprints = [...current, ...upcoming.filter((s) => !s.endsAt || Date.parse(s.endsAt) > now())];
      const status = new Map(statuses.map((s) => [s.id, s]));
      const sprint = new Map(sprints.map((s) => [s.id, { id: s.id, name: s.name, state: s.state, boardId: null, start: s.startsAt || '', end: s.endsAt || '' }]));
      const mineQ = `assignee = ${quote(me)}`;
      const notDone = statuses.filter((s) => s.category === 'done').map((s) => ` AND status != ${quote(s.name)}`).join('');
      // The search has no paging and returns 50 at most: ask for what matters instead of everything.
      // Open work, newest first, plus every task of each active or future sprint (done ones too, for progress).
      const queries = [`${mineQ}${notDone} ORDER BY updated DESC`,
        ...sprints.filter((s) => s.state === 'active' || s.state === 'future').map((s) => `${mineQ} AND sprint = ${quote(s.name)} ORDER BY updated DESC`)];
      const found = new Map();
      for (const q of queries) {
        for (const i of await rpc('work_search_issues', { q, projectId: p.id, limit: PER_PROJECT })) found.set(i.key, i);
      }
      return [...found.values()].map((i) => {
        const st = status.get(i.statusId);
        return { key: i.key, summary: i.title || '', status: st?.name || '', statusId: i.statusId || '',
          statusCategory: STATUS_CATEGORY[st?.category] || '', priority: i.priority || '', type: i.type || '', updated: '', due: '',
          created: '', resolved: '', assignee: me, parent: i.parentKey || '', url: issueUrl.replace('{site}', site.replace(/\/+$/, '')).replace('{key}', encodeURIComponent(i.key)), sprint: sprint.get(i.sprintId) || null };
      });
    } catch (e) { skipped.push({ project: p.key, error: e }); return []; } }));
    // one broken project must not hide the rest; only fail when nothing could be read
    if (skipped.length === list.length && skipped.length) throw skipped[0].error;
    warnings = skipped.map((s) => `${s.project}: ${s.error.message}`);
    return perProject.flat();
  };

  // open tasks plus everything of mine in an active sprint
  const search = async () => (await mineAll()).filter((i) => i.statusCategory !== 'done' || i.sprint?.state === 'active');

  // earliest future sprint among my tasks, with my tasks in it
  const nextSprint = async () => {
    const future = (await mineAll()).filter((i) => i.sprint?.state === 'future');
    const sprint = future.map((i) => i.sprint).sort((a, b) => Date.parse(a.start || 8.64e15) - Date.parse(b.start || 8.64e15))[0];
    return sprint ? { sprint, items: future.filter((i) => i.sprint.id === sprint.id) } : { sprint: null, items: [] };
  };

  // ---- single-issue reads and writes (close flow, comments, moving status)
  const projectKey = (key) => String(key).split('-')[0];
  const CATEGORY = { todo: 'new', in_progress: 'indeterminate', done: 'done' };

  const issue = async (key) => {
    const i = await rpc('work_get_issue', { key });
    return { key, url: issueUrl.replace('{site}', site.replace(/\/+$/, '')).replace('{key}', encodeURIComponent(key)), summary: i.title || '',
      status: i.status?.name || '', type: i.type || '', priority: i.priority || '', labels: (i.labels || []).map((l) => l.name || l),
      parent: i.parentKey ? { key: i.parentKey, summary: '' } : null, subtasks: [], reporter: null,
      assignee: i.assignee ? { name: i.assignee.name || '', accountId: i.assignee.id || '' } : null,
      description: String(i.description || '').slice(0, 4000), comments: [] };
  };
  const me = async () => ({ name: await memberName(await projects()), accountId: '' });
  const transitions = async (key) => {
    const [list, statuses] = await Promise.all([rpc('work_list_transitions', { key }), ref('work_list_statuses', { key: projectKey(key) }).catch(() => [])]);
    const category = new Map(statuses.map((s) => [s.id, CATEGORY[s.category] || '']));
    return list.filter((t) => t.available !== false).map((t) => ({ id: String(t.toStatusId), name: t.toStatusName, to: t.toStatusName,
      toId: String(t.toStatusId), toCategory: category.get(t.toStatusId) || '' }));
  };

  // Write tools are discovered from tools/list and called with their own parameter names, so a renamed
  // parameter does not break us; anything we cannot fill is reported instead of guessed.
  const WRITE = {
    comment: { tool: /comment/i, deny: /list|get|delete|update|edit/i, fill: { key: /^(issue)?_?key$|issue_?key/i, text: /^(body|text|comment|content|markdown|message)$/i } },
    status: { tool: /change_?status|transition/i, deny: /list|get/i, fill: { key: /^(issue)?_?key$|issue_?key/i, statusId: /status_?id/i } },
  };
  const call = async (kind, values) => {
    const spec = WRITE[kind];
    const tool = [...(await loadTools()).values()].find((t) => spec.tool.test(t.name) && !spec.deny.test(t.name));
    if (!tool) throw fail(`Mirror no expone una herramienta para ${kind === 'comment' ? 'comentar' : 'cambiar el estado'} con tu token.`, 'mirror_read_only', 409);
    const props = Object.keys(tool.inputSchema?.properties || {});
    const args = {};
    for (const [slot, re] of Object.entries(spec.fill)) { const p = props.find((n) => re.test(n)); if (p) args[p] = values[slot]; }
    const missing = (tool.inputSchema?.required || []).filter((n) => !(n in args));
    if (missing.length) throw fail(`No sé completar ${missing.join(', ')} en ${tool.name}.`, 'mirror_write_unsupported', 501);
    return rpc(tool.name, args);
  };
  const comment = async (key, text) => { await call('comment', { key, text }); };
  const transition = async (key, statusId) => { memo.clear(); await call('status', { key, statusId }); };

  return { warnings: () => warnings, search, nextSprint, issue, me, transitions, comment, transition, projects, call: rpc, forget: () => { session = null; tools = null; resolved = null; memo.clear(); } };
};
