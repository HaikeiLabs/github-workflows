import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planRun, parseConfig } from '../../.github/scripts/agent-evals/plan.mjs';
import { tempRepo, agentSuite, skillEvals, at } from './helpers.mjs';

const repo = tempRepo({
  'evals/suites/a.json': agentSuite('a1', 'a2'),
  'evals/suites/b.json': agentSuite('b1'),
});

const config = parseConfig({
  kind: 'agent',
  suites: 'evals/suites/*.json',
  profiles: '["fast", "glm"]',
  slices: '{"fast": 8}',
  passesPerDay: '3',
  rateLimited: '{"glm": {"hours": "0,8,16", "slices": 1, "watch": ["o/other"]}}',
  runners: '{"glm": "cf-pool", "*": "default-pool"}',
  oidcProfiles: 'gl*',
  oidcEnvironment: 'evals-env',
});

test('parseConfig: rejects bad JSON and unknown profiles with a message', () => {
  assert.throws(() => parseConfig({ kind: 'agent', suites: 'x', profiles: 'nope' }), /profiles/);
  assert.throws(() => parseConfig({ kind: 'agent', suites: 'x', profiles: '["a"]', rateLimited: '{"b": {"hours": "1"}}' }), /b/);
  assert.throws(() => parseConfig({ kind: 'robot', suites: 'x', profiles: '["a"]' }), /kind/);
});

test('parseConfig: refuses a schedule that cannot cover every case within 24h', () => {
  assert.throws(() => parseConfig({ kind: 'agent', suites: 'x', profiles: '["g"]', rateLimited: '{"g": {"hours": "1,6,11", "slices": 4}}' }),
    /g: 4 slices need at least 4 hours, it has 3/);
  assert.throws(() => parseConfig({ kind: 'agent', suites: 'x', profiles: '["a"]', slices: '{"a": 9}', passesPerDay: '3' }),
    /a: 9 slices x 3 passes is 27 slice runs a day; one run an hour allows 24/);
  parseConfig({ kind: 'agent', suites: 'x', profiles: '["a"]', slices: '{"a": 8}', passesPerDay: '3' });
});

test('planRun: one slice per due profile; the rate-limited profile only in its hour and with no conflict', async () => {
  const now = at('2026-12-15T08:07Z');
  const out = await planRun({ config, repoDir: repo, now, hour: 8, history: [], findConflicts: async () => [] });
  assert.deepEqual(out.include.map((j) => [j.profile, j.k, j.n, j.runner, j.environment]), [
    ['fast', 1, 2, 'default-pool', ''],
    ['glm', 1, 1, 'cf-pool', 'evals-env'],
  ]);
  const glm = out.include[1];
  assert.deepEqual(glm.groups.map((g) => [g.suite, g.ids]), [['evals/suites/a.json', ['a1', 'a2']], ['evals/suites/b.json', ['b1']]]);
  assert.equal(glm.rateLimited, true);
  assert.match(glm.artifact, /^agent-evals-slice\.agent\.glm\.1of1\.[0-9a-f]{8}$/);
  assert.match(glm.groupsJson, /^\[/);
});

test('planRun: a conflict defers the rate-limited slice; a failed check defers it too', async () => {
  const now = at('2026-12-15T08:07Z');
  const busy = await planRun({ config, repoDir: repo, now, hour: 8, history: [],
    findConflicts: async () => [{ repo: 'o/other', runId: 4, name: 'eval (glm 1/1)' }] });
  assert.deepEqual(busy.include.map((j) => j.profile), ['fast']);
  assert.match(busy.decisions.glm, /deferred: o\/other run 4 has eval \(glm 1\/1\)/);
  const broken = await planRun({ config, repoDir: repo, now, hour: 8, history: [], findConflicts: async () => { throw new Error('HTTP 403'); } });
  assert.match(broken.decisions.glm, /deferred: could not check .*HTTP 403/);
  assert.deepEqual(broken.include.map((j) => j.profile), ['fast']);
});

test('planRun: outside the hour no check is made; the conflict check is skipped when nothing is due', async () => {
  let checked = 0;
  const out = await planRun({ config, repoDir: repo, now: at('2026-12-15T09:07Z'), hour: 9, history: [],
    findConflicts: async () => { checked++; return []; } });
  assert.equal(checked, 0);
  assert.deepEqual(out.include.map((j) => j.profile), ['fast']);
  assert.match(out.decisions.glm, /not one of glm's hours/);
});

test('planRun: skill kind slices by case and keeps the hash of each suite', async () => {
  const skills = tempRepo({ 'skills/s/SKILL.md': 's', 'skills/s/evals/evals.json': skillEvals(1, 2, 3, 4) });
  const cfg = parseConfig({ kind: 'skill', suites: 'skills/*', profiles: '["q"]', slices: '{"q": 2}' });
  const out = await planRun({ config: cfg, repoDir: skills, now: at('2026-12-15T08:07Z'), hour: 8, history: [], findConflicts: async () => [] });
  assert.deepEqual(out.include[0].groups.map((g) => [g.suite, g.ids, g.cases]), [['skills/s', [1, 2], '1-2']]);
  assert.match(out.include[0].groups[0].hash, /^[0-9a-f]{64}$/);
  assert.deepEqual(out.current.map((s) => s.suite), ['skills/s']);
});
