import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSliceRecord } from '../../.github/scripts/agent-evals/record.mjs';
import { rollingScore, renderReport, issueAction } from '../../.github/scripts/agent-evals/rolling.mjs';
import { HOUR, at } from './helpers.mjs';

const NOW = at('2026-12-15T12:00Z');
const bench = (suite, cases) => ({ schema: 'haikei.eval-benchmark.v1', results: [{ suite, total: 0, passed: 0,
  cases: cases.map(([id, runs, passedRuns]) => ({ id, runs, passed_runs: passedRuns, passed: runs === passedRuns })) }] });

test('buildSliceRecord: per-case runs from benchmark.json, the suite hash from the plan', () => {
  const rec = buildSliceRecord({
    profile: 'p', kind: 'agent', k: 1, n: 2, planKey: 'pk', status: { status: 'below', message: '' },
    groups: [{ suite: 'evals/a.json', hash: 'h1', ids: ['x', 'y'] }],
    benchmarks: [bench('a', [['x', 1, 1], ['y', 1, 0]])],
    meta: { repo: 'o/r', sha: 'abc', runId: 5 },
  });
  assert.deepEqual(rec.suites, [{ suite: 'evals/a.json', hash: 'h1', cases: [
    { id: 'x', runs: 1, passed: 1 }, { id: 'y', runs: 1, passed: 0 }] }]);
  assert.equal(rec.schema, 'agent-evals.slice.v1');
  assert.equal(rec.status, 'below');
});

test('buildSliceRecord: a benchmark suite name maps back to the planned suite by basename', () => {
  const rec = buildSliceRecord({ profile: 'p', kind: 'skill', k: 1, n: 1, planKey: 'pk', status: { status: 'ok' },
    groups: [{ suite: 'skills/kei-cli', hash: 'h', ids: [1, 2] }],
    benchmarks: [bench('kei-cli', [[1, 1, 1], [2, 1, 1]])], meta: {} });
  assert.equal(rec.suites[0].cases.length, 2);
  // Unknown suites in a benchmark are dropped, not invented.
  const odd = buildSliceRecord({ profile: 'p', kind: 'skill', k: 1, n: 1, planKey: 'pk', status: { status: 'ok' },
    groups: [{ suite: 'skills/a', hash: 'h', ids: [1] }], benchmarks: [bench('other', [[1, 1, 1]])], meta: {} });
  assert.deepEqual(odd.suites[0].cases, []);
});

const rec = (profile, hoursAgo, suite, hash, cases, status = 'ok') => ({
  schema: 'agent-evals.slice.v1', profile, status, createdAt: NOW - hoursAgo * HOUR,
  suites: [{ suite, hash, cases: cases.map(([id, runs, passed]) => ({ id, runs, passed })) }] });
const current = [{ suite: 's/a', hash: 'A', ids: [1, 2] }, { suite: 's/b', hash: 'B', ids: [1] }];

test('rollingScore: sums runs over the 24h window; a cell is decided only when every case ran', () => {
  const records = [
    rec('g', 2, 's/a', 'A', [[1, 1, 1], [2, 1, 1]]),
    rec('g', 10, 's/a', 'A', [[1, 1, 1], [2, 1, 0]]),
    rec('g', 30, 's/a', 'A', [[1, 1, 0], [2, 1, 0]]), // outside 24h
    rec('g', 3, 's/b', 'B', [[1, 2, 2]]),
    rec('q', 1, 's/a', 'A', [[1, 1, 1]]),
  ];
  const r = rollingScore({ records, now: NOW, current, profiles: ['g', 'q'], reportOnly: [], threshold: 0.9 });
  assert.deepEqual(r.cells['s/a'].g, { passed: 3, total: 4, covered: true, passes: 2, state: 'fail' });
  assert.deepEqual(r.cells['s/b'].g, { passed: 2, total: 2, covered: true, passes: 1, state: 'pass' });
  assert.equal(r.cells['s/a'].q.state, 'partial');
  assert.equal(r.passed, false);
  assert.match(r.problems.join('\n'), /`s\/a` is below 90\.0% on `g` \(3\/4 runs/);
});

test('rollingScore: a gating cell with no run of any version of its suite for 36h is a problem', () => {
  // The profile has been in the rotation for over 36h (its oldest record arms the check).
  const records = [rec('g', 1, 's/b', 'B', [[1, 1, 1]]), rec('g', 40, 's/b', 'B', [[1, 1, 1]])];
  const r = rollingScore({ records, now: NOW, current, profiles: ['g'], reportOnly: [], threshold: 0.9 });
  assert.equal(r.cells['s/a'].g.state, 'none');
  assert.equal(r.passed, false, 'unscored');
  assert.match(r.problems.join('\n'), /`s\/a` has no score on `g` in the last 36h/);
  // Scored in the last 36h (not 24h) but not since: partial, not a problem.
  const r2 = rollingScore({ records: [...records, rec('g', 30, 's/a', 'A', [[1, 1, 1]])], now: NOW, current, profiles: ['g'], reportOnly: [], threshold: 0.9 });
  assert.equal(r2.cells['s/a'].g.state, 'none');
  assert.equal(r2.problems.length, 0);
  assert.equal(r2.decided, false, 'not every gating cell is decided, so the issue is left alone');
});

test('rollingScore: report-only profiles never fail; all decided and passing passes', () => {
  const records = [
    rec('g', 1, 's/a', 'A', [[1, 1, 1], [2, 1, 1]]), rec('g', 1, 's/b', 'B', [[1, 1, 1]]),
    rec('r', 1, 's/a', 'A', [[1, 1, 0], [2, 1, 0]]), rec('g', 40, 's/b', 'B', [[1, 1, 1]]), rec('r', 40, 's/a', 'A', [[1, 1, 0]]),
  ];
  const r = rollingScore({ records, now: NOW, current, profiles: ['g', 'r'], reportOnly: ['r'], threshold: 0.9 });
  assert.equal(r.passed, true);
  assert.equal(r.decided, true);
  assert.equal(r.notes.length, 2, 'below on s/a and nothing on s/b, both informational');
  const md = renderReport({ score: r, profiles: ['g', 'r'], reportOnly: ['r'], threshold: 0.9, kind: 'agent', runUrl: 'u' });
  assert.match(md, /<!-- agent-evals-rolling:agent -->/);
  assert.match(md, /`r` \(informational\)/);
  assert.match(md, /✅ 100\.0% \(2\/2 runs, 1 pass\)/);
});

test('rollingScore: a slice that ended unreachable or in error is listed', () => {
  const r = rollingScore({ records: [rec('g', 1, 's/a', 'A', [], 'unreachable')], now: NOW, current, profiles: ['g'], reportOnly: [], threshold: 0.9 });
  assert.match(r.problems.join('\n'), /1 slice of `g` ended unreachable in the last 24h/);
});

test('issueAction: open or update when failing, close when decided and passing, otherwise leave it', () => {
  assert.equal(issueAction({ passed: false, decided: false, existing: null }), 'open');
  assert.equal(issueAction({ passed: false, decided: true, existing: 3 }), 'update');
  assert.equal(issueAction({ passed: true, decided: true, existing: 3 }), 'close');
  assert.equal(issueAction({ passed: true, decided: false, existing: 3 }), 'none');
  assert.equal(issueAction({ passed: true, decided: true, existing: null }), 'none');
});

test('rollingScore: a rotation younger than 36h does not report missing scores yet', () => {
  const young = [rec('g', 2, 's/b', 'B', [[1, 1, 1]])];
  const r = rollingScore({ records: young, now: NOW, current, profiles: ['g'], reportOnly: [], threshold: 0.9 });
  assert.deepEqual(r.problems, []);
  assert.equal(r.passed, true);
  assert.equal(r.decided, false, 'so the issue is neither opened nor closed');
  // Passing firstSeen (from the artifact list) arms it without downloading old records.
  assert.match(rollingScore({ records: young, now: NOW, current, profiles: ['g'], reportOnly: [], threshold: 0.9, firstSeen: { g: NOW - 40 * 3600e3 } }).problems.join('\n'), /`s\/a` has no score on `g`/);
  // Once the oldest slice is 36h old, a cell still without a score is a problem.
  const old = [...young, rec('g', 40, 's/b', 'B', [[1, 1, 1]])];
  assert.match(rollingScore({ records: old, now: NOW, current, profiles: ['g'], reportOnly: [], threshold: 0.9 }).problems.join('\n'), /`s\/a` has no score on `g`/);
});

test('rollingScore: an edited suite is not "missing" while its old version still has recent scores', () => {
  const records = [rec('g', 40, 's/b', 'B', [[1, 1, 1]]), rec('g', 2, 's/a', 'OLD', [[1, 1, 1], [2, 1, 1]]), rec('g', 2, 's/b', 'B', [[1, 1, 1]])];
  const r = rollingScore({ records, now: NOW, current, profiles: ['g'], reportOnly: [], threshold: 0.9 });
  assert.equal(r.cells['s/a'].g.state, 'none');
  assert.deepEqual(r.problems, []);
  assert.equal(r.decided, false);
});

test('rollingScore: a newly added profile is not "missing" until it has been in the rotation for 36h', () => {
  const records = [rec('g', 40, 's/a', 'A', [[1, 1, 1], [2, 1, 1]]), rec('g', 1, 's/a', 'A', [[1, 1, 1], [2, 1, 1]]), rec('g', 1, 's/b', 'B', [[1, 1, 1]])];
  const r = rollingScore({ records, now: NOW, current, profiles: ['g', 'new'], reportOnly: [], threshold: 0.9 });
  assert.deepEqual(r.problems, []);
});
