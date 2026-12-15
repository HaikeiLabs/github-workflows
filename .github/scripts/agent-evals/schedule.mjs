// Which slice of a profile runs in this hour's rotation, if any.
//
// There is no cursor: the slice to run is the least recently run one, read
// from the slice artifacts of earlier runs. So a late, dropped or deferred
// hourly run never skips a slice; the next run picks it up.

const HOUR = 3600 * 1000;
// Hourly cron runs drift: a slice counts as due this much before its interval.
const SLACK = 0.75 * HOUR;
// A rate-limited profile's slice that ran this recently was this hour's.
const SAME_HOUR = 50 * 60 * 1000;

// "0,8,16" or "12-19,23": UTC hours.
export function parseHours(spec) {
  const hours = new Set();
  for (const part of String(spec ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = part.match(/^(\d{1,2})(?:-(\d{1,2}))?$/);
    const from = m && Number(m[1]);
    const to = m && (m[2] === undefined ? from : Number(m[2]));
    if (!m || from > 23 || to > 23 || to < from) throw new Error(`invalid hour spec ${JSON.stringify(part)}: use UTC hours 0-23, like "0,8,16" or "12-19"`);
    for (let h = from; h <= to; h++) hours.add(h);
  }
  if (!hours.size) throw new Error(`invalid hour spec ${JSON.stringify(spec)}: no hour given`);
  return hours;
}

// history: [{profile, k, n, planKey, createdAt}] of earlier slices.
export function pickSlice({ profile, n, planKey, history }) {
  const last = new Map();
  for (const h of history) {
    if (h.profile !== profile || h.n !== n || h.planKey !== planKey) continue;
    if (!last.has(h.k) || h.createdAt > last.get(h.k)) last.set(h.k, h.createdAt);
  }
  let best = { k: 1, lastAt: last.get(1) ?? null };
  for (let k = 1; k <= n; k++) {
    const at = last.get(k) ?? null;
    if (at === null) return { k, lastAt: null };
    if (at < best.lastAt) best = { k, lastAt: at };
  }
  return best;
}

const ago = (ms) => `${(ms / HOUR).toFixed(1)}h ago`;

// hours: a Set of UTC hours for a rate-limited profile, else undefined. Such a
// profile runs one slice in each of its hours (so its passes per day are its
// hours / its slices), and only guards against a second run in the same hour.
// Other profiles run a slice when it is due: every 24h / passesPerDay.
export function decideLane({ profile, n, planKey, history, now, hour, hours, passesPerDay }) {
  if (hours && !hours.has(hour)) return { run: false, reason: `hour ${hour} UTC is not one of ${profile}'s hours` };
  const minGap = hours ? SAME_HOUR : (24 * HOUR) / passesPerDay - SLACK;
  const { k, lastAt } = pickSlice({ profile, n, planKey, history });
  if (lastAt === null) return { run: true, k, reason: `slice ${k}/${n} has not run` };
  if (now - lastAt < minGap) {
    return { run: false, reason: `every slice ran recently: slice ${k}/${n} ran ${ago(now - lastAt)}` };
  }
  return { run: true, k, reason: `slice ${k}/${n} last ran ${ago(now - lastAt)}` };
}
