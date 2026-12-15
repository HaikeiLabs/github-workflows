import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activeProfileJobs, jobUsesProfile } from '../../.github/scripts/agent-evals/conflicts.mjs';
import { fakeApi } from './helpers.mjs';

test('jobUsesProfile: the gate and rotation job names, not a profile that merely shares a prefix', () => {
  assert.ok(jobUsesProfile('eval (rl-model 1/1)', 'rl-model'));
  assert.ok(jobUsesProfile('rotation / slice (rl-model 3/14)', 'rl-model'));
  assert.ok(!jobUsesProfile('eval (rl-model-fast 1/1)', 'rl-model'));
  assert.ok(!jobUsesProfile('scope', 'rl-model'));
});

const runs = (ids) => ({ total_count: ids.length, workflow_runs: ids.map((id) => ({ id })) });
const jobs = (...list) => ({ total_count: list.length, jobs: list.map(([name, status]) => ({ name, status, html_url: `u/${name}` })) });

test('activeProfileJobs: queued or running jobs of the profile in every watched repository, except this run', async () => {
  const api = fakeApi({
    'GET /repos/o/a/actions/runs?status=in_progress&per_page=100': runs([1, 7]),
    'GET /repos/o/a/actions/runs?status=queued&per_page=100': runs([]),
    'GET /repos/o/a/actions/runs?status=waiting&per_page=100': runs([]),
    'GET /repos/o/a/actions/runs?status=pending&per_page=100': runs([]),
    'GET /repos/o/a/actions/runs?status=requested&per_page=100': runs([]),
    'GET /repos/o/a/actions/runs/1/jobs?filter=latest&per_page=100': jobs(['eval (glm 1/1)', 'in_progress'], ['eval (qwen 1/2)', 'in_progress']),
    'GET /repos/o/b/actions/runs?status=in_progress&per_page=100': runs([]),
    'GET /repos/o/b/actions/runs?status=queued&per_page=100': runs([2]),
    'GET /repos/o/b/actions/runs?status=waiting&per_page=100': runs([]),
    'GET /repos/o/b/actions/runs?status=pending&per_page=100': runs([]),
    'GET /repos/o/b/actions/runs?status=requested&per_page=100': runs([]),
    'GET /repos/o/b/actions/runs/2/jobs?filter=latest&per_page=100': jobs(['eval (glm 1/1)', 'completed'], ['x / slice (glm 2/4)', 'queued']),
  });
  const found = await activeProfileJobs({ api, repos: ['o/a', 'o/b'], profile: 'glm', selfRunId: 7 });
  assert.deepEqual(found.map((j) => [j.repo, j.runId, j.name]), [['o/a', 1, 'eval (glm 1/1)'], ['o/b', 2, 'x / slice (glm 2/4)']]);
  assert.ok(!api.calls.some((c) => c.url.includes('/runs/7/')), 'its own run is not inspected');
});

test('activeProfileJobs: an API error is not "no conflict"', async () => {
  const api = fakeApi({});
  await assert.rejects(activeProfileJobs({ api, repos: ['o/private'], profile: 'glm', selfRunId: 1 }), /o\/private/);
});

test('activeProfileJobs: pages through a run with more than 100 jobs', async () => {
  const many = Array.from({ length: 100 }, (_, i) => [`eval (other ${i + 1}/120)`, 'in_progress']);
  const api = fakeApi({
    'GET /repos/o/a/actions/runs?status=in_progress&per_page=100': runs([3]),
    'GET /repos/o/a/actions/runs?status=queued&per_page=100': runs([]),
    'GET /repos/o/a/actions/runs?status=waiting&per_page=100': runs([]),
    'GET /repos/o/a/actions/runs?status=pending&per_page=100': runs([]),
    'GET /repos/o/a/actions/runs?status=requested&per_page=100': runs([]),
    'GET /repos/o/a/actions/runs/3/jobs?filter=latest&per_page=100': jobs(...many),
    'GET /repos/o/a/actions/runs/3/jobs?filter=latest&per_page=100&page=2': jobs(['eval (glm 1/1)', 'queued']),
  });
  const found = await activeProfileJobs({ api, repos: ['o/a'], profile: 'glm', selfRunId: 1 });
  assert.deepEqual(found.map((j) => j.name), ['eval (glm 1/1)']);
});
