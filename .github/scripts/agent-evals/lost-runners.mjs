// Re-runs an agent-evals run once when an eval shard's self-hosted runner died
// (Spot reclaim, OOM kill): GitHub then annotates the job "lost communication
// with the server" or "received a shutdown signal". A score failure has its
// own annotation and never triggers a re-run.
//
// The re-run is GitHub's "re-run failed jobs", which also re-runs the shards
// that failed on a score; the agent-evals shard job reuses the result such a
// shard recorded in the earlier attempt instead of running it again, so a
// score failure stays a failure (kei docs/agent-evals/agent-evals.template.yaml).
//
// api(method, path) is a GitHub REST client (github.mjs).

// A runner that vanished (Spot reclaim, OOM kill of the runner container), or
// one that shut down gracefully (Spot drain): its step then ends on SIGINT or
// SIGTERM, exit 130 or 143, in a job that failed rather than was cancelled.
const LOST_RUNNER = [
  /lost communication with the server/i,
  /received a shutdown signal/i,
  /^Process completed with exit code 1(30|43)\.$/,
];
// The job timeout cancels the step the same way; that is the shard's failure.
const TIMED_OUT = /exceeded the maximum execution time/i;

export function lostRunnerMessage(annotations) {
  const messages = (annotations ?? []).map((a) => String(a.message ?? ''));
  if (messages.some((m) => TIMED_OUT.test(m))) return null;
  // The most specific message first, for the log.
  for (const re of LOST_RUNNER) {
    const found = messages.find((m) => re.test(m));
    if (found) return found;
  }
  return null;
}

// "eval (<profile> k/n)", also as "<caller job> / eval (...)".
export const isEvalShard = (name) => /(?:^|\/ )eval \(/.test(String(name ?? ''));

const MAX_PAGES = 10;

export async function findLostShards({ api, repo, runId, attempt }) {
  const path = `/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`;
  const jobs = [];
  for (let page = 1; ; page++) {
    if (page > MAX_PAGES) throw new Error(`more than ${MAX_PAGES * 100} jobs in run ${runId}`);
    const doc = await api('GET', page === 1 ? path : `${path}&page=${page}`);
    const list = doc.jobs ?? [];
    jobs.push(...list);
    if (list.length < 100) break;
  }
  const lost = [];
  for (const job of jobs) {
    if (job.conclusion !== 'failure' || !isEvalShard(job.name)) continue;
    const message = lostRunnerMessage(await api('GET', `/repos/${repo}/check-runs/${job.id}/annotations?per_page=100`));
    if (message) lost.push({ id: job.id, name: job.name, url: job.html_url, message });
  }
  return lost;
}

export function rerunDecision({ conclusion, attempt, maxAttempts, lost }) {
  if (conclusion !== 'failure') return { rerun: false, reason: `the run ended ${conclusion}` };
  if (attempt >= maxAttempts) return { rerun: false, reason: `attempt ${attempt} is the last (max ${maxAttempts})` };
  if (!lost.length) return { rerun: false, reason: 'no eval shard lost its runner: the failures stand' };
  return { rerun: true, reason: `${lost.length} eval shard(s) lost their runner` };
}

export async function rerunLostShards({ api, repo, runId, attempt, conclusion, maxAttempts }) {
  // Decide on what needs no API first, so the last attempt costs nothing.
  const early = rerunDecision({ conclusion, attempt, maxAttempts, lost: [{}] });
  if (!early.rerun) return { ...early, lost: [] };
  const lost = await findLostShards({ api, repo, runId, attempt });
  const decision = rerunDecision({ conclusion, attempt, maxAttempts, lost });
  if (decision.rerun) await api('POST', `/repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`);
  return { ...decision, lost };
}
