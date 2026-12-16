import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lostRunnerMessage, isEvalShard, findLostShards, rerunDecision, rerunLostShards } from '../../.github/scripts/agent-evals/lost-runners.mjs';
import { fakeApi } from './helpers.mjs';

const LOST = 'The self-hosted runner lost communication with the server. Verify the machine is running and has a healthy network connection.';
const SHUTDOWN = 'The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.';
const BELOW = 'one or more suites are below 0.90 on kei-gemini-flash; see the agent-evals comment';
const note = (message) => ({ message, annotation_level: 'failure' });

test('lostRunnerMessage: runner lost or shut down, not a score or runner-script failure', () => {
  assert.equal(lostRunnerMessage([note(LOST)]), LOST);
  assert.equal(lostRunnerMessage([note('Process completed with exit code 130.'), note(SHUTDOWN)]), SHUTDOWN);
  assert.equal(lostRunnerMessage([note(BELOW), note('Process completed with exit code 1.')]), null);
  assert.equal(lostRunnerMessage([note('the eval runner failed on glm (error)')]), null);
  assert.equal(lostRunnerMessage([]), null);
});

test('lostRunnerMessage: a step cancelled by a draining runner (exit 130), but not by the job timeout', () => {
  // What GitHub records when Spot drains the node: the job fails (a user
  // cancel would end it "cancelled"), its step got SIGINT.
  const drained = [note('The operation was canceled.'), note('Process completed with exit code 130.')];
  assert.equal(lostRunnerMessage(drained), 'Process completed with exit code 130.');
  assert.equal(lostRunnerMessage([note('Process completed with exit code 143.')]), 'Process completed with exit code 143.');
  const timedOut = [note('The job running on runner kei-agent-evals-kei-x has exceeded the maximum execution time of 120 minutes.'), ...drained];
  assert.equal(lostRunnerMessage(timedOut), null, 'a timeout is the shard\'s own failure');
  assert.equal(lostRunnerMessage([note('Process completed with exit code 1300.')]), null);
});

test('isEvalShard: the gate and serial shard jobs, also inside a calling workflow', () => {
  assert.ok(isEvalShard('eval (kei-cf-glm-5.3 9/22)'));
  assert.ok(isEvalShard('evals / eval (glm 1/1)'));
  assert.ok(!isEvalShard('agent-evals-report'));
  assert.ok(!isEvalShard('scope'));
  assert.ok(!isEvalShard('nightly'));
});

const jobsPage = (...list) => ({ total_count: list.length, jobs: list.map(([id, name, conclusion]) => ({ id, name, conclusion, html_url: `u/${id}` })) });

test('findLostShards: only failed eval shards whose annotations say the runner was lost', async () => {
  const api = fakeApi({
    'GET /repos/o/r/actions/runs/9/attempts/1/jobs?per_page=100': jobsPage(
      [1, 'scope', 'success'],
      [2, 'eval (gemini 1/3)', 'failure'],
      [3, 'eval (gemini 2/3)', 'failure'],
      [4, 'eval (gemini 3/3)', 'success'],
      [5, 'eval (glm 1/1)', 'failure'],
      [6, 'agent-evals-report', 'failure'],
    ),
    'GET /repos/o/r/check-runs/2/annotations?per_page=100': [note(LOST)],
    'GET /repos/o/r/check-runs/3/annotations?per_page=100': [note(BELOW), note('Process completed with exit code 1.')],
    'GET /repos/o/r/check-runs/5/annotations?per_page=100': [note('Process completed with exit code 130.'), note(SHUTDOWN)],
  });
  const lost = await findLostShards({ api, repo: 'o/r', runId: 9, attempt: 1 });
  assert.deepEqual(lost.map((j) => [j.id, j.name]), [[2, 'eval (gemini 1/3)'], [5, 'eval (glm 1/1)']]);
  assert.ok(!api.calls.some((c) => c.url.includes('/check-runs/6/')), 'the report job is never inspected');
});

test('findLostShards: reads every page of jobs', async () => {
  const page1 = jobsPage(...Array.from({ length: 100 }, (_, i) => [100 + i, `eval (p ${i + 1}/101)`, 'success']));
  const api = fakeApi({
    'GET /repos/o/r/actions/runs/9/attempts/1/jobs?per_page=100': page1,
    'GET /repos/o/r/actions/runs/9/attempts/1/jobs?per_page=100&page=2': jobsPage([7, 'eval (p 101/101)', 'failure']),
    'GET /repos/o/r/check-runs/7/annotations?per_page=100': [note(LOST)],
  });
  const lost = await findLostShards({ api, repo: 'o/r', runId: 9, attempt: 1 });
  assert.deepEqual(lost.map((j) => j.id), [7]);
});

test('findLostShards: an API error is thrown, never read as "nothing lost"', async () => {
  await assert.rejects(findLostShards({ api: fakeApi({}), repo: 'o/r', runId: 9, attempt: 1 }), /unexpected GET/);
});

test('rerunDecision: once, after a failed first attempt with a lost runner', () => {
  const lost = [{ id: 2, name: 'eval (gemini 1/3)' }];
  assert.deepEqual(rerunDecision({ conclusion: 'failure', attempt: 1, maxAttempts: 2, lost }).rerun, true);
  assert.deepEqual(rerunDecision({ conclusion: 'failure', attempt: 2, maxAttempts: 2, lost }).rerun, false, 'never loops');
  assert.deepEqual(rerunDecision({ conclusion: 'failure', attempt: 1, maxAttempts: 2, lost: [] }).rerun, false, 'a score failure is not re-run');
  assert.deepEqual(rerunDecision({ conclusion: 'success', attempt: 1, maxAttempts: 2, lost }).rerun, false);
  assert.deepEqual(rerunDecision({ conclusion: 'cancelled', attempt: 1, maxAttempts: 2, lost }).rerun, false, 'a cancelled run stays cancelled');
  assert.match(rerunDecision({ conclusion: 'failure', attempt: 2, maxAttempts: 2, lost }).reason, /attempt 2/);
});

test('rerunLostShards: re-runs the failed jobs of the run once, and only when decided', async () => {
  const routes = {
    'GET /repos/o/r/actions/runs/9/attempts/1/jobs?per_page=100': jobsPage([2, 'eval (gemini 1/3)', 'failure']),
    'GET /repos/o/r/check-runs/2/annotations?per_page=100': [note(LOST)],
    'POST /repos/o/r/actions/runs/9/rerun-failed-jobs': null,
  };
  const api = fakeApi(routes);
  const out = await rerunLostShards({ api, repo: 'o/r', runId: 9, attempt: 1, conclusion: 'failure', maxAttempts: 2 });
  assert.equal(out.rerun, true);
  assert.equal(api.calls.filter((c) => c.method === 'POST').length, 1);

  const again = fakeApi(routes);
  const second = await rerunLostShards({ api: again, repo: 'o/r', runId: 9, attempt: 2, conclusion: 'failure', maxAttempts: 2 });
  assert.equal(second.rerun, false);
  assert.equal(again.calls.length, 0, 'the last attempt is not even inspected');
});
