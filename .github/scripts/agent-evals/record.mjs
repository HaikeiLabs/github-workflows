// slice.json: what one slice ran and scored, per case, so the rolling score
// can add up runs across slices and check that every case was covered.
//
// benchmarks are the runner's haikei.eval-benchmark.v1 documents. A result's
// suite is named by the runner (a skill's directory name, an agent suite's
// file name without .json); it is mapped back to the planned suite path, and
// only the planned case ids are kept.

const base = (p) => String(p).split('/').pop().replace(/\.json$/, '');

export function buildSliceRecord({ profile, kind, k, n, planKey, status, groups, benchmarks, meta = {} }) {
  const suites = groups.map((g) => ({ suite: g.suite, hash: g.hash, cases: [] }));
  const bySuite = (name) => suites.find((s) => s.suite === name) ?? suites.find((s) => base(s.suite) === base(name));
  for (const doc of benchmarks) {
    if (doc?.schema !== 'haikei.eval-benchmark.v1' || !Array.isArray(doc.results)) continue;
    for (const r of doc.results) {
      const target = bySuite(r?.suite ?? '');
      if (!target) continue;
      const planned = new Set(groups.find((g) => g.suite === target.suite).ids.map(String));
      for (const c of Array.isArray(r.cases) ? r.cases : []) {
        if (!planned.has(String(c?.id))) continue;
        const runs = Number.isInteger(c.runs) && c.runs > 0 ? c.runs : 1;
        const passed = Number.isInteger(c.passed_runs) ? Math.min(c.passed_runs, runs) : (c.passed ? runs : 0);
        target.cases.push({ id: c.id, runs, passed });
      }
    }
  }
  return {
    schema: 'agent-evals.slice.v1',
    kind,
    profile,
    slice: { k, n, planKey },
    status: String(status?.status ?? 'error'),
    message: String(status?.message ?? ''),
    repo: meta.repo ?? null,
    sha: meta.sha ?? null,
    run_id: meta.runId ?? null,
    suites,
  };
}
