import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSuggestions } from '../suggest.js';

const at = (hhmm) => Date.parse(`2026-11-06T${hhmm}:00`);
const prompts = (key, title, ...times) => times.map((t) => ({ at: at(t), key, ticket: key.startsWith('AB-') ? key : '', title }));
const brief = (list) => list.map((s) => [s.kind, s.description, new Date(s.start).toTimeString().slice(0, 5), new Date(s.end).toTimeString().slice(0, 5)]).reverse();

test('one block per task, short detours absorbed, pauses offered as meetings', () => {
  const found = buildSuggestions({ prompts: [
    ...prompts('AB-1', 'arreglar export', '09:00', '09:10', '09:20', '09:30', '09:35', '09:45'),
    ...prompts('s2', 'otra cosa', '09:32'),
    ...prompts('AB-2', 'revisar logs', '10:45', '10:55', '11:05'),
  ] });
  assert.deepEqual(brief(found), [
    ['session', '[AB-1]: arreglar export', '09:00', '09:45'],
    ['gap', 'Reunión', '09:45', '10:45'],
    ['session', '[AB-2]: revisar logs', '10:45', '11:05'],
  ]);
  assert.deepEqual(found.map((s) => s.label), ['investigacion', 'meeting', 'desarrollo']);
});

test('time already logged or dismissed is not suggested again', () => {
  const list = prompts('s1', 'tarea', '09:00', '09:12', '09:24', '09:36', '09:48', '10:00');
  const range = (a, b) => ({ start: new Date(at(a)).toISOString(), end: new Date(at(b)).toISOString() });
  assert.deepEqual(brief(buildSuggestions({ prompts: list, busy: [range('09:15', '09:40')] })),
    [['session', 'tarea', '09:00', '09:15'], ['session', 'tarea', '09:40', '10:00']]);
  assert.deepEqual(buildSuggestions({ prompts: list, busy: [range('08:00', '11:00')] }), []);
});

test('long absences and a single stray prompt suggest nothing', () => {
  assert.deepEqual(buildSuggestions({ prompts: [...prompts('s1', 'a', '08:00'), ...prompts('s2', 'b', '15:00')] }), []);
});
