// The rolling score: per suite x profile, passed runs / total runs over the
// slices of the last 24 hours, for the suite's current content only.
//
// A cell is decided (pass or fail) once every case of the suite ran at least
// once in the window; until then it is partial. A gating cell with no score
// at all for 36 hours is a problem in itself, so a silently broken slice
// cannot leave the issue closed; that check starts once the oldest record is
// 36 hours old, so a new rotation does not open the issue on its first day.
// Pass records of the last 36 hours or more. Report-only profiles are shown
// but never fail.

const HOUR = 3600 * 1000;
const BAD_SLICE = new Set(['unreachable', 'error', 'incomplete']);

const pct = (r) => `${(100 * r).toFixed(1)}%`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 'es'}`;
const sliceWord = (n) => `${n} slice${n === 1 ? '' : 's'}`;

export function rollingScore({ records, now, current, profiles, reportOnly = [], threshold, windowHours = 24, staleHours = 36 }) {
  const ro = new Set(reportOnly);
  const since = now - windowHours * HOUR;
  const staleSince = now - staleHours * HOUR;
  const hashOf = new Map(current.map((s) => [s.suite, s.hash]));
  const cells = {};
  const lastScored = {};
  const badSlices = {};
  const oldest = Math.min(...records.map((r) => r.createdAt));
  const staleArmed = oldest <= staleSince;
  for (const s of current) {
    cells[s.suite] = Object.fromEntries(profiles.map((p) => [p, { passed: 0, total: 0, ids: new Set(), passes: 0 }]));
    lastScored[s.suite] = {};
  }
  for (const rec of records) {
    if (!profiles.includes(rec.profile) || rec.createdAt < staleSince) continue;
    const inWindow = rec.createdAt >= since;
    if (inWindow && BAD_SLICE.has(rec.status)) {
      const key = `${rec.profile}\0${rec.status}`;
      badSlices[key] = (badSlices[key] ?? 0) + 1;
    }
    for (const s of rec.suites ?? []) {
      if (!hashOf.has(s.suite) || hashOf.get(s.suite) !== s.hash || !(s.cases ?? []).length) continue;
      const prev = lastScored[s.suite][rec.profile] ?? -Infinity;
      lastScored[s.suite][rec.profile] = Math.max(prev, rec.createdAt);
      if (!inWindow) continue;
      const cell = cells[s.suite][rec.profile];
      cell.passes += 1;
      for (const c of s.cases) {
        cell.total += c.runs;
        cell.passed += c.passed;
        cell.ids.add(String(c.id));
      }
    }
  }

  const problems = [];
  const notes = [];
  const flag = (profile, msg) => (ro.has(profile) ? notes : problems).push(msg);
  const out = {};
  let decided = true;
  for (const s of current) {
    out[s.suite] = {};
    for (const p of profiles) {
      const c = cells[s.suite][p];
      const covered = c.total > 0 && s.ids.every((id) => c.ids.has(String(id)));
      const state = c.total === 0 ? 'none' : !covered ? 'partial' : c.passed / c.total >= threshold ? 'pass' : 'fail';
      out[s.suite][p] = { passed: c.passed, total: c.total, covered, passes: c.passes, state };
      if (!ro.has(p) && (state === 'none' || state === 'partial')) decided = false;
      if (state === 'fail') {
        flag(p, `\`${s.suite}\` is below ${pct(threshold)} on \`${p}\` (${c.passed}/${c.total} runs, ${plural(c.passes, 'pass')})`);
      } else if (staleArmed && !(lastScored[s.suite][p] > -Infinity)) {
        flag(p, `\`${s.suite}\` has no score on \`${p}\` in the last ${staleHours}h`);
      }
    }
  }
  for (const [key, n] of Object.entries(badSlices).sort()) {
    const [p, status] = key.split('\0');
    flag(p, `${sliceWord(n)} of \`${p}\` ended ${status} in the last ${windowHours}h`);
  }
  return { cells: out, problems, notes, passed: problems.length === 0, decided };
}

const CELL = { pass: '✅', fail: '❌', partial: '⏳' };

export function renderReport({ score, profiles, reportOnly = [], threshold, kind, runUrl, windowHours = 24 }) {
  const ro = new Set(reportOnly);
  const suites = Object.keys(score.cells).sort();
  const head = ['Suite', ...profiles.map((p) => `\`${p}\`${ro.has(p) ? ' (informational)' : ''}`)];
  const line = (cells) => `| ${cells.join(' | ')} |`;
  const rows = suites.map((suite) => [`\`${suite}\``, ...profiles.map((p) => {
    const c = score.cells[suite][p];
    if (c.state === 'none') return '—';
    const mark = c.state === 'fail' && ro.has(p) ? 'ℹ️' : CELL[c.state];
    const detail = `${c.passed}/${c.total} runs, ${plural(c.passes, 'pass')}${c.state === 'partial' ? ', not every case yet' : ''}`;
    return `${mark} ${pct(c.passed / c.total)} (${detail})`;
  })]);
  const verdict = !score.passed ? 'failing' : score.decided ? 'passing' : 'passing so far';
  return [
    `<!-- agent-evals-rolling:${kind} -->`,
    `### ${score.passed ? '✅' : '❌'} Agent evals (${kind}), rolling ${windowHours}h: ${verdict}`,
    '',
    `Threshold ${pct(threshold)} of passed runs / total runs per suite per model, over every slice of the last ${windowHours}h. Latest [run](${runUrl}).`,
    '',
    ...(suites.length ? [line(head), line(head.map(() => '---')), ...rows.map(line), ''] : ['No suites.', '']),
    ...(score.problems.length ? ['**Failing:**', ...score.problems.map((p) => `- ${p}`), ''] : []),
    ...(score.notes.length ? ['**Informational (report-only, does not fail):**', ...score.notes.map((n) => `- ${n}`), ''] : []),
    '<sub>⏳ partial: not every case has run in the window yet. — no score in the window. A changed suite starts a fresh score.</sub>',
  ].join('\n');
}

// What to do with the "below threshold" issue.
export function issueAction({ passed, decided, existing }) {
  if (!passed) return existing ? 'update' : 'open';
  return existing && decided ? 'close' : 'none';
}
