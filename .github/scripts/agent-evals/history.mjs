// The rotation's memory: one artifact per slice that ran, named
//   agent-evals-slice.<kind>.<profile>.<k>of<n>.<planKey>
// holding slice.json. The artifact list says which slices ran and when; the
// slice.json files hold the scores.
import { readZipEntry } from './zip.mjs';

const PREFIX = 'agent-evals-slice';
const NAME = /^agent-evals-slice\.(agent|skill)\.([a-z0-9][a-z0-9._-]{0,63})\.([1-9][0-9]{0,3})of([1-9][0-9]{0,3})\.([0-9a-f]{8})$/;

export const artifactName = ({ kind, profile, k, n, planKey }) => `${PREFIX}.${kind}.${profile}.${k}of${n}.${planKey}`;

export function parseArtifactName(name) {
  const m = String(name).match(NAME);
  if (!m) return null;
  const [, kind, profile, k, n, planKey] = m;
  if (Number(k) > Number(n)) return null;
  return { kind, profile, k: Number(k), n: Number(n), planKey };
}

// Slice artifacts of this kind created at or after since (ms), newest first.
// The artifact list is newest first, so paging stops at the first older page.
export async function listSliceArtifacts({ api, repo, kind, since, maxPages = 20 }) {
  const found = [];
  for (let page = 1; page <= maxPages; page++) {
    const doc = await api('GET', `/repos/${repo}/actions/artifacts?per_page=100&page=${page}`);
    const list = doc.artifacts ?? [];
    let older = false;
    for (const a of list) {
      const createdAt = Date.parse(a.created_at);
      if (createdAt < since) { older = true; continue; }
      const parsed = parseArtifactName(a.name);
      if (!parsed || a.expired || parsed.kind !== kind) continue;
      found.push({ id: a.id, runId: a.workflow_run?.id ?? null, createdAt, ...parsed });
    }
    if (older || list.length < 100) return found;
  }
  // Ran out of pages before reaching since: older slices are missing.
  found.truncated = true;
  return found;
}

// download(id) -> Buffer of the artifact zip. An unreadable artifact is skipped:
// its slice then counts as not scored, which the rolling score reports.
export async function readSliceRecords({ artifacts, download }) {
  const records = [];
  for (const a of artifacts) {
    try {
      const entry = readZipEntry(await download(a.id), 'slice.json');
      if (!entry) continue;
      const doc = JSON.parse(entry.toString('utf8'));
      if (doc?.schema !== 'agent-evals.slice.v1') continue;
      records.push({ ...doc, createdAt: a.createdAt });
    } catch {
      // skipped, see above
    }
  }
  return records;
}
