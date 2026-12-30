// Local time log: running timer, manual entries and the user's recurring blocks, kept in one JSON file.
// Writes only on explicit actions.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const LABELS = { desarrollo: 'Desarrollo', tarea: 'Tarea', investigacion: 'Investigación', meeting: 'Meeting', reviews: 'Pull reviews' };

const HISTORY_DAYS = 28;
const BLOCKS = 8;
const RECENT = 200;
const DAY_MS = 86_400_000;

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

export const createTimelog = ({ file, ticketPattern, now = () => Date.now() }) => {
  const TICKET = new RegExp(`\\b(?:${ticketPattern})\\b`);
  let queue = Promise.resolve();

  // a missing file is an empty log; a broken one must fail instead of being overwritten
  const load = async () => {
    let raw;
    try { raw = await fsp.readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { entries: [], dismissed: [] }; throw e; }
    try {
      const { entries, dismissed = [] } = JSON.parse(raw);
      if (Array.isArray(entries)) return { entries, dismissed };
    } catch { /* reported below */ }
    throw fail(`El registro de tiempo está dañado: revisá ${file}`, 500);
  };
  const read = async () => (await load()).entries;
  const write = async (data) => {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    await fsp.rename(tmp, file);
  };
  // one write at a time: each change starts from what the previous one saved
  const change = (fn) => {
    const run = queue.then(async () => {
      const data = await load();
      const result = fn(data.entries, data.dismissed);
      data.entries.sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
      await write(data);
      return result;
    });
    queue = run.catch(() => {});
    return run;
  };

  const shape = (e) => (e ? {
    id: e.id, description: e.description, start: e.start, end: e.end || null, label: e.label,
    project: LABELS[e.label] || e.label, tags: [], ticket: TICKET.exec(e.description)?.[0] || null,
  } : null);

  const fields = ({ label, description }) => {
    if (!Object.hasOwn(LABELS, label)) throw fail('Elegí una etiqueta');
    return { label, description: String(description || '').trim().slice(0, 500) || LABELS[label] };
  };
  const instant = (value, name) => {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) throw fail(`Falta la hora de ${name}`);
    if (ms > now() + 60_000) throw fail(`La hora de ${name} está en el futuro`);
    return ms;
  };
  const find = (entries, id) => {
    const entry = entries.find((e) => e.id === id);
    if (!entry) throw fail('Ese registro ya no existe', 404);
    return entry;
  };
  const stopRunning = (entries) => entries.filter((e) => !e.end).forEach((e) => { e.end = iso(now()); });

  const start = async (body = {}) => {
    const data = fields(body);
    return change((entries) => {
      stopRunning(entries);
      const entry = { id: randomUUID(), ...data, start: iso(now()), end: null };
      entries.push(entry);
      return shape(entry);
    });
  };

  const stop = async () => change((entries) => stopRunning(entries));

  // create (no id) or edit an entry; a running one may be edited without giving it an end
  const save = async (body = {}) => {
    const data = fields(body);
    const from = instant(body.start, 'inicio');
    return change((entries) => {
      const current = body.id ? find(entries, body.id) : null;
      let end = null;
      if (!current || current.end || body.end) {
        const to = instant(body.end, 'fin');
        if (to <= from) throw fail('El fin tiene que ser posterior al inicio');
        if (to - from > DAY_MS) throw fail('Un registro no puede durar más de 24 h');
        end = iso(to);
      }
      const entry = current || { id: randomUUID() };
      Object.assign(entry, data, { start: iso(from), end });
      if (!current) entries.push(entry);
      return shape(entry);
    });
  };

  const remove = async (id) => change((entries) => { entries.splice(entries.indexOf(find(entries, id)), 1); });

  // a suggestion the user rejected: remembered so it is not offered again
  const dismiss = async (body = {}) => {
    const range = { start: iso(instant(body.start, 'inicio')), end: iso(instant(body.end, 'fin')) };
    return change((_entries, dismissed) => { dismissed.push(range); });
  };
  // ranges that must not be suggested: logged, running (until now) or rejected
  const busy = async () => {
    const { entries: logged, dismissed } = await load();
    return [...logged.map((e) => ({ start: e.start, end: e.end || iso(now()) })), ...dismissed];
  };

  // entries that started inside [from, to]
  const entries = async (from, to) => (await read()).map(shape)
    .filter((e) => Date.parse(e.start) >= from && Date.parse(e.start) <= to);

  // most repeated entries that are not about a ticket
  const recurringBlocks = (list) => {
    const by = new Map();
    for (const e of list) {
      if (e.ticket) continue;
      const key = `${e.description.toLowerCase()}|${e.label}`;
      const block = by.get(key) || by.set(key, { description: e.description, label: e.label, project: e.project, count: 0 }).get(key);
      block.count += 1;
    }
    return [...by.values()].filter((b) => b.count >= 2).sort((a, b) => b.count - a.count).slice(0, BLOCKS);
  };

  // what was worked on before, once each and latest first: the search of "¿en qué estás trabajando?"
  const recentWork = (list) => [...list.reduce((by, e) => {
    const key = `${e.description.toLowerCase()}|${e.label}`;
    return by.has(key) ? by : by.set(key, { description: e.description, label: e.label, project: e.project, start: e.start });
  }, new Map()).values()].slice(0, RECENT);

  const status = async () => {
    const all = (await read()).map(shape);
    const startOfDay = new Date(now()); startOfDay.setHours(0, 0, 0, 0);
    const todayHours = all.filter((e) => e.end && Date.parse(e.start) >= startOfDay.getTime())
      .reduce((sum, e) => sum + (Date.parse(e.end) - Date.parse(e.start)) / 3_600_000, 0);
    return {
      running: all.find((e) => !e.end) || null, last: all.find((e) => e.end) || null,
      todayHours: Math.round(todayHours * 100) / 100, labels: LABELS, recent: recentWork(all),
      blocks: recurringBlocks(all.filter((e) => Date.parse(e.start) >= now() - HISTORY_DAYS * DAY_MS)),
    };
  };

  // a task timer keeps the label and text last used for that ticket
  const startTask = async ({ key, summary }) => {
    const previous = (await read()).map(shape).find((e) => e.ticket === key);
    return start(previous || { label: 'desarrollo', description: `[${key}]: ${summary}` });
  };

  return { status, start, stop, startTask, save, remove, dismiss, busy, entries, entriesBetween: entries };
};
