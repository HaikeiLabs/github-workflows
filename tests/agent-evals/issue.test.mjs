import assert from 'node:assert/strict';
import { test } from 'node:test';
import { syncIssue, findIssue } from '../../.github/scripts/agent-evals/issue.mjs';
import { fakeApi } from './helpers.mjs';

const marker = '<!-- agent-evals-rolling:agent -->';
const issue = (number, body, extra = {}) => ({ number, body, user: { type: 'Bot' }, ...extra });

test('findIssue: the bot issue carrying this kind\'s marker, not a pull request or a human copy', async () => {
  const api = fakeApi({
    'GET /repos/o/r/issues?state=open&per_page=100&page=1': [
      issue(1, `${marker} copy`, { user: { type: 'User' } }),
      issue(2, `${marker}`, { pull_request: {} }),
      issue(3, '<!-- agent-evals-rolling:skill -->'),
      issue(4, `x ${marker}`),
    ],
  });
  assert.equal((await findIssue({ api, repo: 'o/r', kind: 'agent' })).number, 4);
});

test('syncIssue: opens, updates and closes; none touches nothing', async () => {
  const body = `${marker}\nreport`;
  const none = fakeApi({ 'GET /repos/o/r/issues?state=open&per_page=100&page=1': [] });
  assert.equal(await syncIssue({ api: none, repo: 'o/r', kind: 'agent', title: 'T', score: { passed: true, decided: true }, body, runUrl: 'u' }), 'none');

  const open = fakeApi({
    'GET /repos/o/r/issues?state=open&per_page=100&page=1': [],
    'POST /repos/o/r/issues': (b) => ({ number: 9, ...b }),
  });
  assert.equal(await syncIssue({ api: open, repo: 'o/r', kind: 'agent', title: 'T', score: { passed: false, decided: false }, body, runUrl: 'u' }), 'open');
  assert.deepEqual(open.calls.at(-1).body, { title: 'T', body });

  const update = fakeApi({
    'GET /repos/o/r/issues?state=open&per_page=100&page=1': [issue(5, marker)],
    'PATCH /repos/o/r/issues/5': (b) => b,
  });
  await syncIssue({ api: update, repo: 'o/r', kind: 'agent', title: 'T2', score: { passed: false, decided: true }, body, runUrl: 'u' });
  assert.deepEqual(update.calls.at(-1).body, { title: 'T2', body });

  const close = fakeApi({
    'GET /repos/o/r/issues?state=open&per_page=100&page=1': [issue(5, marker)],
    'POST /repos/o/r/issues/5/comments': (b) => b,
    'PATCH /repos/o/r/issues/5': (b) => b,
  });
  assert.equal(await syncIssue({ api: close, repo: 'o/r', kind: 'agent', title: 'T', score: { passed: true, decided: true }, body, runUrl: 'u' }), 'close');
  assert.match(close.calls[1].body.body, /rolling score passed/);
  assert.deepEqual(close.calls[2].body, { state: 'closed', state_reason: 'completed' });
});
