import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHours, pickSlice, decideLane } from '../../.github/scripts/agent-evals/schedule.mjs';
import { HOUR, at } from './helpers.mjs';

test('parseHours: lists and ranges in UTC hours; bad input throws', () => {
  assert.deepEqual([...parseHours('0,8,16')], [0, 8, 16]);
  assert.deepEqual([...parseHours('12-15, 20')], [12, 13, 14, 15, 20]);
  assert.throws(() => parseHours('24'), /hour/);
  assert.throws(() => parseHours('5-2'), /hour/);
  assert.throws(() => parseHours(''), /hour/);
});

const hist = (...entries) => entries.map(([k, iso, key = 'pk']) => ({ profile: 'p', k, n: 3, planKey: key, createdAt: at(iso) }));

test('pickSlice: a slice never run first, then the least recently run; other plans ignored', () => {
  assert.deepEqual(pickSlice({ profile: 'p', n: 3, planKey: 'pk', history: [] }), { k: 1, lastAt: null });
  assert.deepEqual(pickSlice({ profile: 'p', n: 3, planKey: 'pk',
    history: hist([1, '2026-12-15T01:00Z'], [3, '2026-12-15T02:00Z']) }), { k: 2, lastAt: null });
  assert.deepEqual(pickSlice({ profile: 'p', n: 3, planKey: 'pk',
    history: hist([1, '2026-12-15T05:00Z'], [2, '2026-12-15T03:00Z'], [3, '2026-12-15T04:00Z'], [2, '2026-12-14T03:00Z']) }),
  { k: 2, lastAt: at('2026-12-15T03:00Z') });
  // A slice of a different partition (suites changed) does not count.
  assert.equal(pickSlice({ profile: 'p', n: 3, planKey: 'pk',
    history: hist([1, '2026-12-15T05:00Z', 'old'], [2, '2026-12-15T03:00Z'], [3, '2026-12-15T04:00Z']) }).k, 1);
});

test('decideLane: an ordinary profile runs a slice when it is due (passes per day)', () => {
  const now = at('2026-12-15T10:07Z');
  // 8 slices, 3 passes a day: a slice is due every 8h, less 45 minutes of slack.
  const lane = (history) => decideLane({ profile: 'p', n: 8, planKey: 'pk', history, now, hour: 10, passesPerDay: 3 });
  assert.deepEqual(lane([]), { run: true, k: 1, reason: 'slice 1/8 has not run' });
  const all = Array.from({ length: 8 }, (_, i) => ({ profile: 'p', k: i + 1, n: 8, planKey: 'pk', createdAt: now - (i + 1) * 0.8 * HOUR }));
  const d = lane(all);
  assert.equal(d.run, false);
  assert.match(d.reason, /slice 8\/8 ran 6\.4h ago/);
  all[7].createdAt = now - 7.5 * HOUR;
  assert.deepEqual(lane(all), { run: true, k: 8, reason: 'slice 8/8 last ran 7.5h ago' }, 'due within the 45 minute slack');
});

test('decideLane: a rate-limited profile runs only in its hours; the hours set how often, not an interval', () => {
  const now = at('2026-12-15T06:20Z');
  const base = { profile: 'g', n: 1, planKey: 'pk', now, hours: parseHours('1,6,11'), passesPerDay: 99 };
  assert.deepEqual(decideLane({ ...base, hour: 9, history: [] }), { run: false, reason: "hour 9 UTC is not one of g's hours" });
  assert.equal(decideLane({ ...base, hour: 6, history: [] }).run, true);
  // Uneven hours: 5h after the last run is still due at the next hour.
  const ran = (h) => [{ profile: 'g', k: 1, n: 1, planKey: 'pk', createdAt: now - h * HOUR }];
  assert.equal(decideLane({ ...base, hour: 6, history: ran(5) }).run, true);
  // A second run in the same hour (a late cron and the next one) does not repeat it.
  assert.deepEqual(decideLane({ ...base, hour: 6, history: ran(0.1) }), { run: false, reason: 'slice 1/1 already ran in hour 6 UTC' });
});

test('decideLane: contiguous hours each run a slice, though the artifact time is when the last slice ended', () => {
  // A slice started 12:11 and uploaded at 12:40; the 13:11 run must still run.
  const hours = parseHours('12-19');
  const history = [{ profile: 'g', k: 1, n: 8, planKey: 'pk', createdAt: at('2026-12-15T12:40Z') }];
  const d = decideLane({ profile: 'g', n: 8, planKey: 'pk', history, now: at('2026-12-15T13:11Z'), hour: 13, hours, passesPerDay: 3 });
  assert.deepEqual(d, { run: true, k: 2, reason: 'slice 2/8 has not run' });
  const again = [...history, { profile: 'g', k: 2, n: 8, planKey: 'pk', createdAt: at('2026-12-15T13:30Z') }];
  assert.equal(decideLane({ profile: 'g', n: 8, planKey: 'pk', history: again, now: at('2026-12-15T13:52Z'), hour: 13, hours, passesPerDay: 3 }).run, false);
});
