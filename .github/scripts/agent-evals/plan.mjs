// One hourly rotation run: which slice of which profile runs now.
import { globRe, loadUnits } from './units.mjs';
import { partition, planKey, casesSpec } from './slices.mjs';
import { parseHours, decideLane } from './schedule.mjs';
import { artifactName } from './history.mjs';

const PROFILE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const DEFAULT_SLICES = 8;

function json(label, text, fallback) {
  if (text === undefined || text === null || String(text).trim() === '') return fallback;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} is not JSON: ${JSON.stringify(String(text).slice(0, 80))}`);
  }
}

const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);

// The workflow inputs, checked once, with a message naming the bad input.
export function parseConfig({ kind, suites, profiles, reportOnly, slices, passesPerDay, rateLimited, runners, oidcProfiles, oidcEnvironment }) {
  if (kind !== 'agent' && kind !== 'skill') throw new Error(`kind must be agent or skill, got ${JSON.stringify(kind)}`);
  const list = json('profiles', profiles);
  if (!Array.isArray(list) || !list.length || !list.every((p) => PROFILE.test(p))) {
    throw new Error('profiles must be a JSON list of model profile names (a-z0-9._-)');
  }
  const known = (label) => (p) => {
    if (!list.includes(p)) throw new Error(`${label} names ${p}, which is not in profiles`);
  };
  const ro = json('report-only-profiles', reportOnly, []);
  if (!Array.isArray(ro)) throw new Error('report-only-profiles must be a JSON list');
  ro.forEach(known('report-only-profiles'));
  const sl = json('slices', slices, {});
  if (!isObject(sl) || !Object.values(sl).every((n) => Number.isInteger(n) && n >= 1 && n <= 999)) {
    throw new Error('slices must map a profile to a whole number of slices (1-999)');
  }
  Object.keys(sl).forEach(known('slices'));
  const passes = Number(passesPerDay ?? 3);
  if (!(passes > 0 && passes <= 24)) throw new Error(`passes-per-day must be above 0 and at most 24, got ${passesPerDay}`);
  const rl = json('rate-limited-profiles', rateLimited, {});
  if (!isObject(rl)) throw new Error('rate-limited-profiles must be a JSON object');
  const limited = {};
  for (const [p, v] of Object.entries(rl)) {
    known('rate-limited-profiles')(p);
    const n = v?.slices ?? 1;
    if (!Number.isInteger(n) || n < 1 || n > 999) throw new Error(`rate-limited-profiles.${p}.slices must be 1-999`);
    const watch = v?.watch ?? [];
    if (!Array.isArray(watch) || !watch.every((r) => REPO.test(r))) throw new Error(`rate-limited-profiles.${p}.watch must list owner/repo names`);
    const hours = parseHours(v?.hours);
    // One slice per hour: more slices than hours never covers every case in 24h.
    if (n > hours.size) throw new Error(`rate-limited-profiles.${p}: ${n} slices need at least ${n} hours, it has ${hours.size}`);
    limited[p] = { hours, slices: n, watch };
  }
  // A run takes at most one slice of a profile, and runs are hourly.
  for (const p of list) {
    if (limited[p]) continue;
    const n = sl[p] ?? DEFAULT_SLICES;
    if (n * passes > 24) throw new Error(`${p}: ${n} slices x ${passes} passes is ${n * passes} slice runs a day; one run an hour allows 24`);
  }
  const rn = json('runners', runners, { '*': 'ubuntu-latest' });
  if (!isObject(rn) || !Object.values(rn).every((l) => typeof l === 'string' && /^[A-Za-z0-9._-]+$/.test(l))) {
    throw new Error('runners must map a profile glob to a runner label');
  }
  const runnerOf = (p) => {
    const hit = Object.entries(rn).find(([g]) => globRe(g).test(p));
    if (!hit) throw new Error(`no runner for profile ${p}: add a "*" entry to runners`);
    return hit[1];
  };
  const oidc = String(oidcProfiles ?? '').split(/\s+/).filter(Boolean).map(globRe);
  const env = String(oidcEnvironment ?? '');
  if (oidc.length && !/^[A-Za-z0-9._-]+$/.test(env)) throw new Error('oidc-profiles needs an oidc-environment');
  return {
    kind,
    suites,
    profiles: list,
    reportOnly: ro,
    passesPerDay: passes,
    slicesOf: (p) => limited[p]?.slices ?? sl[p] ?? DEFAULT_SLICES,
    limited,
    runnerOf,
    environmentOf: (p) => (oidc.some((re) => re.test(p)) ? env : ''),
  };
}

// findConflicts(profile) -> [{repo, runId, name}] of the profile's queued or
// running jobs elsewhere; it may throw, which defers the slice.
export async function planRun({ config, repoDir, now, hour, history, findConflicts }) {
  const { suites, units } = loadUnits({ repoDir, kind: config.kind, globs: config.suites });
  const include = [];
  const decisions = {};
  for (const profile of config.profiles) {
    const slices = partition(units, config.slicesOf(profile));
    if (!slices.length) {
      decisions[profile] = 'no suites';
      continue;
    }
    const key = planKey(slices);
    const limited = config.limited[profile];
    const lane = decideLane({ profile, n: slices.length, planKey: key, history, now, hour, hours: limited?.hours, passesPerDay: config.passesPerDay });
    if (!lane.run) {
      decisions[profile] = lane.reason;
      continue;
    }
    if (limited) {
      let busy;
      try {
        busy = await findConflicts(profile);
      } catch (err) {
        decisions[profile] = `deferred: could not check for other ${profile} jobs (${err.message})`;
        continue;
      }
      if (busy.length) {
        const b = busy[0];
        decisions[profile] = `deferred: ${b.repo} run ${b.runId} has ${b.name}`;
        continue;
      }
    }
    const hashOf = new Map(suites.map((s) => [s.suite, s.hash]));
    const groups = slices[lane.k - 1].map((g) => ({
      suite: g.suite, hash: hashOf.get(g.suite), ids: g.ids,
      ...(config.kind === 'skill' ? { cases: casesSpec(g.ids) } : {}),
    }));
    include.push({
      profile, k: lane.k, n: slices.length, planKey: key,
      runner: config.runnerOf(profile), environment: config.environmentOf(profile),
      rateLimited: Boolean(limited),
      artifact: artifactName({ kind: config.kind, profile, k: lane.k, n: slices.length, planKey: key }),
      groups, groupsJson: JSON.stringify(groups),
    });
    decisions[profile] = `run slice ${lane.k}/${slices.length}: ${lane.reason}`;
  }
  return { include, decisions, current: suites };
}
