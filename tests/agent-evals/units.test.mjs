import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverSuites, loadUnits } from '../../.github/scripts/agent-evals/units.mjs';
import { partition, planKey, casesSpec } from '../../.github/scripts/agent-evals/slices.mjs';
import { tempRepo, agentSuite, skillEvals } from './helpers.mjs';

test('agent suites: globs select files, sorted, each one whole unit', () => {
  const repo = tempRepo({
    'evals/suites/b.json': agentSuite('b1', 'b2', 'b3'),
    'evals/suites/a.json': agentSuite('a1'),
    'evals/model-profiles.yaml': 'profiles: {}\n',
  });
  assert.deepEqual(discoverSuites({ repoDir: repo, kind: 'agent', globs: 'evals/suites/*.json' }),
    ['evals/suites/a.json', 'evals/suites/b.json']);
  const units = loadUnits({ repoDir: repo, kind: 'agent', globs: 'evals/suites/*.json' });
  assert.deepEqual(units.suites.map((s) => [s.suite, s.ids]), [
    ['evals/suites/a.json', ['a1']], ['evals/suites/b.json', ['b1', 'b2', 'b3']]]);
  // agentware's runner takes no case range: a unit is a whole suite.
  assert.deepEqual(units.units.map((u) => [u.suite, u.ids, u.weight]), [
    ['evals/suites/a.json', ['a1'], 1], ['evals/suites/b.json', ['b1', 'b2', 'b3'], 3]]);
  assert.match(units.suites[0].hash, /^[0-9a-f]{64}$/);
});

test('skill suites: a directory with evals/evals.json; one unit per case; hash covers the whole skill', () => {
  const repo = tempRepo({
    'skills/x/SKILL.md': 'x',
    'skills/x/evals/evals.json': skillEvals(1, 2, 3),
    'skills/y/SKILL.md': 'no evals here',
  });
  const units = loadUnits({ repoDir: repo, kind: 'skill', globs: 'skills/*' });
  assert.deepEqual(units.suites.map((s) => s.suite), ['skills/x']);
  assert.deepEqual(units.units.map((u) => u.ids), [[1], [2], [3]]);
  const before = units.suites[0].hash;
  const changed = tempRepo({ 'skills/x/SKILL.md': 'x changed', 'skills/x/evals/evals.json': skillEvals(1, 2, 3) });
  assert.notEqual(loadUnits({ repoDir: changed, kind: 'skill', globs: 'skills/*' }).suites[0].hash, before,
    'a SKILL.md change resets the suite score');
});

test('suite paths outside A-Za-z0-9._/- are refused', () => {
  const repo = tempRepo({ 'evals/suites/bad name.json': agentSuite('a') });
  assert.throws(() => loadUnits({ repoDir: repo, kind: 'agent', globs: 'evals/suites/*.json' }), /characters/);
});

test('partition: contiguous, balanced by weight, deterministic, never more slices than units', () => {
  const units = [
    { suite: 's/a', ids: [1], weight: 1 }, { suite: 's/a', ids: [2], weight: 1 },
    { suite: 's/a', ids: [3], weight: 1 }, { suite: 's/b', ids: [1], weight: 1 },
    { suite: 's/b', ids: [2], weight: 1 }, { suite: 's/b', ids: [3], weight: 1 },
  ];
  const slices = partition(units, 3);
  assert.deepEqual(slices, [
    [{ suite: 's/a', ids: [1, 2] }],
    [{ suite: 's/a', ids: [3] }, { suite: 's/b', ids: [1] }],
    [{ suite: 's/b', ids: [2, 3] }],
  ]);
  assert.deepEqual(partition(units, 3), slices);
  assert.equal(partition(units.slice(0, 2), 8).length, 2);
  assert.deepEqual(partition([], 4), []);
});

test('partition: whole-suite units of uneven weight', () => {
  const units = [
    { suite: 'a', ids: ['x'], weight: 24 }, { suite: 'b', ids: ['y'], weight: 3 }, { suite: 'c', ids: ['z'], weight: 23 },
  ];
  assert.deepEqual(partition(units, 2).map((s) => s.map((g) => g.suite)), [['a', 'b'], ['c']]);
  assert.deepEqual(partition(units, 1).map((s) => s.map((g) => g.suite)), [['a', 'b', 'c']]);
});

test('planKey changes with the partition, not with order of calls', () => {
  const a = partition([{ suite: 'a', ids: [1], weight: 1 }, { suite: 'a', ids: [2], weight: 1 }], 2);
  const b = partition([{ suite: 'a', ids: [1], weight: 1 }, { suite: 'a', ids: [2], weight: 1 }], 1);
  assert.match(planKey(a), /^[0-9a-f]{8}$/);
  assert.equal(planKey(a), planKey(structuredClone(a)));
  assert.notEqual(planKey(a), planKey(b));
});

test('casesSpec: consecutive ids as ranges', () => {
  assert.equal(casesSpec([1, 2, 3, 5, 7, 8]), '1-3,5,7-8');
  assert.equal(casesSpec([4]), '4');
});
