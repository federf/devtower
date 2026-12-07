import test from 'node:test';
import assert from 'node:assert/strict';
import { createMirror } from '../mirror.js';

const reply = (result, { sse = false, headers = {} } = {}) => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, result });
  return new Response(sse ? `event: message\ndata: ${body}\n\n` : body, { status: 200, headers: { 'content-type': sse ? 'text/event-stream' : 'application/json', ...headers } });
};
const norm = (n) => n.replace(/[^a-zA-Z0-9]+/g, '_');
const tool = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

const fakeFetch = (log) => async (url, init) => {
  const msg = JSON.parse(init.body);
  log.push({ url, auth: init.headers.authorization, session: init.headers['mcp-session-id'], method: msg.method, name: msg.params?.name, q: msg.params?.arguments?.q });
  if (msg.method === 'initialize') return reply({}, { headers: { 'mcp-session-id': 'S1' } });
  if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
  if (msg.method === 'tools/list') return reply({ tools: ['work.list_projects', 'work.list_members', 'work.list_statuses', 'work.list_sprints', 'work.search_issues'].map((name) => ({ name })) });
  const data = {
    work_list_projects: [{ id: 'p1', key: 'ITIA', name: 'IA' }],
    work_list_members: [{ userId: 'u1', name: 'Ada Lovelace' }, { userId: 'u2', name: 'Bob Roe' }],
    work_list_statuses: [{ id: 's1', name: 'En curso', category: 'in_progress' }, { id: 's2', name: 'Resuelto', category: 'done' }],
    work_list_sprints: [{ id: 'sp1', name: 'Sprint 9', state: 'active', startsAt: '2026-11-23', endsAt: '2026-12-07' }],
    work_search_issues: [
      { key: 'ITIA-1', title: 'A', type: 'Task', parentKey: null, statusId: 's1', sprintId: 'sp1', priority: 'high' },
      { key: 'ITIA-2', title: 'B', type: 'Bug', parentKey: 'ITIA-1', statusId: 's2', sprintId: null, priority: 'low' },
      { key: 'ITIA-3', title: 'C', type: 'Task', parentKey: null, statusId: 's2', sprintId: 'sp1', priority: 'low' },
    ],
  }[norm(msg.params.name)];
  return reply(tool(data), { sse: true });
};

test('mirror: opens one session, sends the bearer token and maps tasks to the Jira shape', async () => {
  const log = [];
  const mirror = createMirror({ site: 'https://mirror.test/', issueUrl: 'https://mirror.test/browse/{key}', userName: 'Ada', fetchImpl: fakeFetch(log), readSecret: async () => ({ password: 'tok' }) });
  const items = await mirror.search();
  assert.equal(log[0].url, 'https://mirror.test/mcp');
  assert.equal(log[0].auth, 'Bearer tok');
  assert.equal(log.filter((l) => l.method === 'initialize').length, 1);
  assert.ok(log.filter((l) => l.name).every((l) => l.session === 'S1'));
  assert.ok(log.filter((l) => l.name).every((l) => l.name.startsWith('work.'))); // dotted real names, not the client-side underscore form
  // ITIA-2 is closed and outside an active sprint: dropped; ITIA-3 is closed but in the active sprint: kept
  assert.deepEqual(items.map((i) => [i.key, i.statusCategory, i.sprint?.state ?? null]), [['ITIA-1', 'indeterminate', 'active'], ['ITIA-3', 'done', 'active']]);
  assert.equal(items[0].summary, 'A');
  assert.equal(items[0].url, 'https://mirror.test/browse/ITIA-1');
  assert.equal(items[0].status, 'En curso');
});

test('mirror: next sprint is the earliest future sprint with my tasks and links', async () => {
  const log = [];
  const f = fakeFetch(log);
  const mirror = createMirror({ site: 'https://m.test', issueUrl: '{site}/work/issue/{key}', userName: 'Ada', readSecret: async () => ({ password: 't' }),
    fetchImpl: async (url, init) => {
      const msg = JSON.parse(init.body);
      if (norm(msg.params?.name || '') === 'work_list_sprints') return reply(tool([{ id: 'f1', name: 'Sprint 10', state: 'future', startsAt: '2026-12-08' }]), { sse: true });
      if (norm(msg.params?.name || '') === 'work_search_issues') return reply(tool([{ key: 'ITIA-9', title: 'N', type: 'Task', statusId: 's1', sprintId: 'f1' }]), { sse: true });
      return f(url, init);
    } });
  const { sprint, items } = await mirror.nextSprint();
  assert.equal(sprint.name, 'Sprint 10');
  assert.deepEqual(items.map((i) => [i.key, i.url]), [['ITIA-9', 'https://m.test/work/issue/ITIA-9']]);
});

test('mirror: missing token, rejected token and unreachable host fail with clear codes', async () => {
  const none = createMirror({ site: 'https://mirror.test', userName: 'Ada', readSecret: async () => null });
  await assert.rejects(none.search(), { code: 'token_missing' });
  const denied = createMirror({ site: 'https://mirror.test', userName: 'Ada', readSecret: async () => ({ password: 'x' }), fetchImpl: async () => new Response('', { status: 401 }) });
  await assert.rejects(denied.search(), { code: 'mirror_auth' });
  const down = createMirror({ site: 'https://mirror.test', userName: 'Ada', readSecret: async () => ({ password: 'x' }), fetchImpl: async () => { throw new Error('ETIMEDOUT'); } });
  await assert.rejects(down.search(), { code: 'mirror_unreachable', message: /VPN/ });
  const nameless = createMirror({ site: 'https://mirror.test', readSecret: async () => ({ password: 'x' }) });
  await assert.rejects(nameless.search(), { code: 'mirror_no_user' });
});

test('mirror: 429 waits Retry-After and retries; gives up with a clear code', async () => {
  const waits = [];
  let first = true;
  const log = [];
  const f = fakeFetch(log);
  const flaky = createMirror({ site: 'https://m.test', userName: 'Ada', readSecret: async () => ({ password: 't' }), sleep: async (ms) => { waits.push(ms); },
    fetchImpl: async (url, init) => { if (JSON.parse(init.body).method === 'initialize' && first) { first = false; return new Response('', { status: 429, headers: { 'retry-after': '2' } }); } return f(url, init); } });
  assert.equal((await flaky.search()).length, 2);
  assert.deepEqual(waits, [2000]);
  const limited = createMirror({ site: 'https://m.test', userName: 'Ada', readSecret: async () => ({ password: 't' }), sleep: async () => {},
    fetchImpl: async () => new Response('', { status: 429 }) });
  await assert.rejects(limited.search(), { code: 'mirror_rate_limited', status: 429 });
});

test('mirror: never more than 3 requests in flight, and reference data is fetched once', async () => {
  const log = [];
  const f = fakeFetch(log);
  let inFlight = 0;
  let peak = 0;
  const mirror = createMirror({ site: 'https://m.test', userName: 'Ada', readSecret: async () => ({ password: 't' }),
    fetchImpl: async (url, init) => { inFlight++; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 2)); try { return await f(url, init); } finally { inFlight--; } } });
  await Promise.all([mirror.search(), mirror.nextSprint()]);
  assert.ok(peak <= 3, `peak ${peak}`);
  const count = (n) => log.filter((l) => l.name && l.name.replace(/\W+/g, '_') === n).length;
  assert.equal(count('work_list_statuses'), 1);
  assert.equal(count('work_search_issues'), 2); // open work + the active sprint, shared by search and next sprint
  const queries = log.filter((l) => l.q).map((l) => l.q);
  assert.ok(queries.some((q) => q === 'assignee = "Ada Lovelace" AND status != "Resuelto" ORDER BY updated DESC'));
  assert.ok(queries.some((q) => q === 'assignee = "Ada Lovelace" AND sprint = "Sprint 9" ORDER BY updated DESC'));
});

test('mirror: comments and status changes use the discovered tool and its own parameter names', async () => {
  const calls = [];
  const tools = [
    { name: 'work.add_comment', inputSchema: { properties: { issueKey: {}, body: {} }, required: ['issueKey', 'body'] } },
    { name: 'work.change_status', inputSchema: { properties: { key: {}, toStatusId: {} }, required: ['key', 'toStatusId'] } },
    { name: 'work.list_transitions', inputSchema: { properties: { key: {} } } },
  ];
  const mirror = createMirror({ site: 'https://m.test', userName: 'Ada', readSecret: async () => ({ password: 't' }), fetchImpl: async (url, init) => {
    const msg = JSON.parse(init.body);
    if (msg.method === 'initialize') return reply({}, { headers: { 'mcp-session-id': 'S' } });
    if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (msg.method === 'tools/list') return reply({ tools });
    calls.push([msg.params.name, msg.params.arguments]);
    return reply(tool({ ok: true }));
  } });
  await mirror.comment('ITIA-1', 'listo');
  await mirror.transition('ITIA-1', 'status-uuid');
  assert.deepEqual(calls, [['work.add_comment', { issueKey: 'ITIA-1', body: 'listo' }], ['work.change_status', { key: 'ITIA-1', toStatusId: 'status-uuid' }]]);
});

test('mirror: without write tools, comment and status change say so instead of guessing', async () => {
  const mirror = createMirror({ site: 'https://m.test', userName: 'Ada', readSecret: async () => ({ password: 't' }), fetchImpl: async (url, init) => {
    const msg = JSON.parse(init.body);
    if (msg.method === 'initialize') return reply({}, { headers: { 'mcp-session-id': 'S' } });
    if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return reply({ tools: [{ name: 'work.list_transitions' }, { name: 'work.get_issue' }] });
  } });
  await assert.rejects(mirror.comment('ITIA-1', 'x'), { code: 'mirror_read_only', status: 409 });
  await assert.rejects(mirror.transition('ITIA-1', 'x'), { code: 'mirror_read_only' });
});

test('mirror: one broken project is reported and skipped, the rest still load; all broken fails with the call named', async () => {
  const build = (broken) => createMirror({ site: 'https://m.test', userName: 'Ada', readSecret: async () => ({ password: 't' }), fetchImpl: async (url, init) => {
    const msg = JSON.parse(init.body);
    if (msg.method === 'initialize') return reply({}, { headers: { 'mcp-session-id': 'S' } });
    if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (msg.method === 'tools/list') return reply({ tools: [] });
    const { name, arguments: args } = msg.params;
    const n = norm(name);
    if (n === 'work_list_projects') return reply(tool([{ id: 'p1', key: 'AAA' }, { id: 'p2', key: 'BBB' }]));
    if (n === 'work_list_members') return reply(tool([{ name: 'Ada Lovelace' }]));
    if (broken.includes(args.key) && n === 'work_list_statuses') return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: "Cannot read properties of undefined (reading 'key')" } }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (n === 'work_list_statuses') return reply(tool([{ id: 's1', name: 'En curso', category: 'in_progress' }]));
    if (n === 'work_list_sprints') return reply(tool([]));
    return reply(tool([{ key: `${args.projectId}-1`, title: 'T', type: 'Task', statusId: 's1', sprintId: null }]));
  } });
  const partial = build(['BBB']);
  assert.equal((await partial.search()).length, 1);
  assert.match(partial.warnings()[0], /^BBB: Mirror \(work_list_statuses BBB\): Cannot read properties/);
  await assert.rejects(build(['AAA', 'BBB']).search(), { message: /work_list_statuses AAA/ });
});
