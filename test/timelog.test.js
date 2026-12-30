import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTimelog } from '../timelog.js';

const NOW = Date.parse('2026-11-06T15:00:00Z');
const setup = async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'timelog-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const clock = { at: NOW };
  const file = path.join(dir, 'timelog.json');
  return { file, clock, api: createTimelog({ file, ticketPattern: 'AB-\\d+', now: () => clock.at }) };
};
const at = (hhmm, day = '06') => `2026-11-${day}T${hhmm}:00Z`;

test('starting a timer stops the running one; entries persist with their label', async (t) => {
  const { api, clock, file } = await setup(t);
  await api.start({ label: 'meeting', description: 'daily' });
  clock.at += 900_000;
  await api.start({ label: 'desarrollo' });
  const s = await api.status();
  assert.equal(s.running.description, 'Desarrollo');
  assert.deepEqual([s.last.project, s.last.end, s.todayHours], ['Meeting', at('15:15'), 0.25]);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).entries.length, 2);
});

test('manual entries can be added, edited and removed, with validation', async (t) => {
  const { api } = await setup(t);
  const entry = { label: 'investigacion', description: 'AB-3 spike', start: at('10:00'), end: at('11:00') };
  const saved = await api.save(entry);
  assert.equal(saved.ticket, 'AB-3');
  await api.save({ ...entry, id: saved.id, label: 'tarea' });
  assert.deepEqual((await api.entries(0, NOW)).map((e) => e.label), ['tarea']);
  await assert.rejects(api.save({ ...entry, label: 'otra' }), /etiqueta/);
  await assert.rejects(api.save({ ...entry, end: at('09:00') }), /posterior/);
  await assert.rejects(api.save({ ...entry, end: '' }), /hora de fin/);
  await assert.rejects(api.save({ ...entry, end: at('23:00') }), /futuro/);
  await api.remove(saved.id);
  await assert.rejects(api.remove(saved.id), /ya no existe/);
});

test('recurring blocks and task timers reuse what was logged before', async (t) => {
  const { api } = await setup(t);
  for (const day of ['03', '04']) await api.save({ label: 'meeting', description: 'daily', start: at('12:00', day), end: at('12:15', day) });
  await api.save({ label: 'investigacion', description: 'AB-7 logs', start: at('13:00'), end: at('14:00') });
  assert.deepEqual((await api.status()).blocks.map((b) => [b.description, b.count]), [['daily', 2]]);
  assert.deepEqual((await api.status()).recent.map((r) => r.description), ['AB-7 logs', 'daily']);
  const again = await api.startTask({ key: 'AB-7', summary: 'x' });
  assert.deepEqual([again.label, again.description], ['investigacion', 'AB-7 logs']);
  const fresh = await api.startTask({ key: 'AB-8', summary: 'Nueva' });
  assert.deepEqual([fresh.label, fresh.description], ['desarrollo', '[AB-8]: Nueva']);
});

test('parallel writes are not lost and a broken file is never overwritten', async (t) => {
  const { api, file } = await setup(t);
  await Promise.all([1, 2, 3].map((n) => api.save({ label: 'tarea', description: `t${n}`, start: at(`0${n}:00`), end: at(`0${n}:30`) })));
  assert.equal((await api.entries(0, NOW)).length, 3);
  await fs.writeFile(file, '{broken');
  await assert.rejects(api.start({ label: 'tarea' }), /dañado/);
  assert.equal(await fs.readFile(file, 'utf8'), '{broken');
});
