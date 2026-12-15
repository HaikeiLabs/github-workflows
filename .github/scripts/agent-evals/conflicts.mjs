// Is a rate-limited profile already in use? Lists the queued and running jobs
// of every watched repository and keeps those that name the profile: the gate's
// "eval (<profile> 1/1)" and the rotation's "slice (<profile> 3/14)".
//
// api(method, path) is a GitHub REST client. A public repository's runs can be
// read with any repository's GITHUB_TOKEN; a private one cannot, and its
// failure is thrown, never read as "nothing running".

export const jobUsesProfile = (name, profile) => String(name ?? '').includes(`(${profile} `);

const ACTIVE = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);

const MAX_PAGES = 10;

// Every item of a paged list endpoint; fails rather than reading a partial list.
async function all(api, path, key) {
  const items = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const doc = await api('GET', page === 1 ? path : `${path}&page=${page}`);
    const list = doc[key] ?? [];
    items.push(...list);
    if (list.length < 100) return items;
  }
  throw new Error(`more than ${MAX_PAGES * 100} ${key} at ${path}`);
}

export async function activeProfileJobs({ api, repos, profile, selfRunId }) {
  const found = [];
  for (const repo of repos) {
    try {
      const runIds = new Set();
      for (const status of ['in_progress', 'queued', 'waiting', 'pending', 'requested']) {
        for (const r of await all(api, `/repos/${repo}/actions/runs?status=${status}&per_page=100`, 'workflow_runs')) runIds.add(r.id);
      }
      for (const runId of [...runIds].sort((a, b) => a - b)) {
        if (runId === selfRunId) continue;
        for (const j of await all(api, `/repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`, 'jobs')) {
          if (ACTIVE.has(j.status) && jobUsesProfile(j.name, profile)) found.push({ repo, runId, name: j.name, url: j.html_url });
        }
      }
    } catch (err) {
      throw new Error(`cannot list the Actions runs of ${repo}: ${err.message}`);
    }
  }
  return found;
}
