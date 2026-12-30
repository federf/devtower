import assert from 'node:assert/strict';
import test from 'node:test';
import { atTime, clockOf, dayOf, endAfter, parseDuration, parseTime } from '../public/time-input.js';

test('times and durations are typed the short way', () => {
  assert.deepEqual(['9', '930', '9:30', '23.05'].map(parseTime), [{ h: 9, m: 0 }, { h: 9, m: 30 }, { h: 9, m: 30 }, { h: 23, m: 5 }]);
  assert.deepEqual(['24', '9:75', 'ayer', ''].map(parseTime), [null, null, null, null]);
  assert.deepEqual(['45', '130', '1:30', '2h15'].map(parseDuration), [45, 90, 90, 135]);
  assert.deepEqual(['0', '1:75', 'x'].map(parseDuration), [null, null, null]);
});

test('an end before the start falls on the next day', () => {
  const start = atTime('2026-11-06', { h: 23, m: 0 });
  const end = endAfter(start, { h: 1, m: 0 });
  assert.deepEqual([dayOf(end), clockOf(end), (end - start) / 3_600_000], ['2026-11-07', '01:00', 2]);
});
