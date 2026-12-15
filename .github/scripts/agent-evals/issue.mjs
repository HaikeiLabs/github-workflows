// The one open "below threshold" issue per eval kind, found by the marker the
// report carries, opened, updated or closed from the rolling score.
import { issueAction } from './rolling.mjs';

export const issueMarker = (kind) => `<!-- agent-evals-rolling:${kind} -->`;

export async function findIssue({ api, repo, kind }) {
  const marker = issueMarker(kind);
  for (let page = 1; page <= 10; page++) {
    const list = await api('GET', `/repos/${repo}/issues?state=open&per_page=100&page=${page}`);
    const hit = list.find((i) => !i.pull_request && i.user?.type === 'Bot' && String(i.body ?? '').includes(marker));
    if (hit || list.length < 100) return hit ?? null;
  }
  return null;
}

export async function syncIssue({ api, repo, kind, title, score, body, runUrl }) {
  const existing = await findIssue({ api, repo, kind });
  const action = issueAction({ passed: score.passed, decided: score.decided, existing: existing?.number ?? null });
  if (action === 'open') await api('POST', `/repos/${repo}/issues`, { title, body });
  if (action === 'update') await api('PATCH', `/repos/${repo}/issues/${existing.number}`, { title, body });
  if (action === 'close') {
    await api('POST', `/repos/${repo}/issues/${existing.number}/comments`, {
      body: `The rolling score passed: every suite is at or above the threshold on every gating model. [Run](${runUrl}).`,
    });
    await api('PATCH', `/repos/${repo}/issues/${existing.number}`, { state: 'closed', state_reason: 'completed' });
  }
  return action;
}
