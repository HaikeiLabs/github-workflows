#!/usr/bin/env node
// Entry point of the agent-evals rotation workflow's steps:
//   node cli.mjs plan    pick this hour's slices          -> outputs matrix, count
//   node cli.mjs gate    re-check a rate-limited profile   -> output deferred
//   node cli.mjs record  write slice.json for one slice
//   node cli.mjs score   rolling score, summary and issue
//   node cli.mjs rerun-lost  re-run an agent-evals run once if a shard's runner died
// Inputs come from the environment (see the workflow); nothing is printed
// that a caller did not pass in.
import fs from 'node:fs';
import path from 'node:path';
import { parseConfig, planRun } from './plan.mjs';
import { activeProfileJobs } from './conflicts.mjs';
import { listSliceArtifacts, readSliceRecords } from './history.mjs';
import { buildSliceRecord } from './record.mjs';
import { rollingScore, renderReport } from './rolling.mjs';
import { syncIssue } from './issue.mjs';
import { loadUnits } from './units.mjs';
import { rerunLostShards } from './lost-runners.mjs';
import { makeApi, setOutput, summary, env } from './github.mjs';

const HOUR = 3600 * 1000;
// Slice history kept for the schedule: longer than any slice's interval.
const HISTORY_HOURS = 72;
const STALE_HOURS = 36;

const repo = () => env('GITHUB_REPOSITORY');
const runId = () => Number(env('GITHUB_RUN_ID', '0'));
const runUrl = () => `${env('GITHUB_SERVER_URL', 'https://github.com')}/${repo()}/actions/runs/${runId()}`;
const api = () => makeApi({ token: env('GITHUB_TOKEN'), apiUrl: env('GITHUB_API_URL', 'https://api.github.com') });

function config() {
  return parseConfig({
    kind: env('EVAL_KIND'),
    suites: env('EVAL_SUITES'),
    profiles: env('EVAL_PROFILES'),
    reportOnly: env('EVAL_REPORT_ONLY_PROFILES'),
    slices: env('EVAL_SLICES'),
    passesPerDay: env('EVAL_PASSES_PER_DAY', '3'),
    rateLimited: env('EVAL_RATE_LIMITED_PROFILES'),
    runners: env('EVAL_RUNNERS'),
    oidcProfiles: env('EVAL_OIDC_PROFILES'),
    oidcEnvironment: env('EVAL_OIDC_ENVIRONMENT'),
  });
}

const watchRepos = (cfg, profile) => [...new Set([repo(), ...(cfg.limited[profile]?.watch ?? [])])];

async function plan() {
  const cfg = config();
  const now = Date.now();
  const override = env('EVAL_HOUR').trim();
  if (override && !/^([01]?[0-9]|2[0-3])$/.test(override)) throw new Error(`hour must be 0-23, got ${override}`);
  const hour = override ? Number(override) : new Date(now).getUTCHours();
  const only = env('EVAL_ONLY_PROFILES').split(/[\s,]+/).filter(Boolean);
  for (const p of only) if (!cfg.profiles.includes(p)) throw new Error(`only-profiles names ${p}, which is not in profiles`);
  if (only.length) cfg.profiles = cfg.profiles.filter((p) => only.includes(p));
  const gh = api();
  const history = await listSliceArtifacts({ api: gh, repo: repo(), kind: cfg.kind, since: now - HISTORY_HOURS * HOUR });
  if (history.truncated) console.log("::warning::the artifact list ran out of pages before 72h: some slices may run early");
  const out = await planRun({
    config: cfg, repoDir: env('REPO_DIR', '.'), now, hour, history,
    findConflicts: (profile) => activeProfileJobs({ api: gh, repos: watchRepos(cfg, profile), profile, selfRunId: runId() }),
  });
  setOutput('matrix', JSON.stringify({ include: out.include }));
  setOutput('count', String(out.include.length));
  summary([`### Agent evals rotation (${cfg.kind}): hour ${hour} UTC`, '',
    '| Profile | This run |', '| --- | --- |',
    ...Object.entries(out.decisions).map(([p, d]) => `| \`${p}\` | ${d.replace(/\|/g, '\\|')} |`)].join('\n'));
}

// Right before a rate-limited slice starts: another job may have started
// since the plan. Deferred means the slice does not run and leaves no
// artifact, so the next run picks it again.
async function gate() {
  const cfg = config();
  const profile = env('PROFILE');
  let reason = '';
  try {
    const busy = await activeProfileJobs({ api: api(), repos: watchRepos(cfg, profile), profile, selfRunId: runId() });
    if (busy.length) reason = `${busy[0].repo} run ${busy[0].runId} has ${busy[0].name}`;
  } catch (err) {
    reason = `could not check for other ${profile} jobs (${err.message})`;
  }
  setOutput('deferred', reason ? 'true' : 'false');
  if (reason) summary(`Deferred \`${profile}\`: ${reason}`);
}

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

function record() {
  const out = env('OUT');
  const readJson = (f) => {
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
  };
  const status = readJson(path.join(out, 'status.json')) ?? { status: 'incomplete', message: 'no status.json' };
  const benchmarks = walk(out).filter((f) => path.basename(f) === 'benchmark.json').map(readJson).filter(Boolean);
  const rec = buildSliceRecord({
    profile: env('PROFILE'), kind: env('EVAL_KIND'), k: Number(env('SLICE_K')), n: Number(env('SLICE_N')), planKey: env('PLAN_KEY'),
    status, groups: JSON.parse(env('GROUPS_JSON', '[]')), benchmarks,
    meta: { repo: repo(), sha: env('GITHUB_SHA'), runId: runId() },
  });
  fs.writeFileSync(path.join(out, 'slice.json'), JSON.stringify(rec, null, 1));
  const runs = rec.suites.reduce((n, s) => n + s.cases.reduce((m, c) => m + c.runs, 0), 0);
  console.log(`slice.json: ${rec.profile} ${rec.slice.k}/${rec.slice.n} ${rec.status}, ${runs} scored run(s)`);
}

async function score() {
  const cfg = config();
  const now = Date.now();
  const threshold = Number(env('EVAL_THRESHOLD', '0.9'));
  if (!(threshold > 0 && threshold <= 1)) throw new Error(`threshold must be in (0, 1], got ${env('EVAL_THRESHOLD')}`);
  const gh = api();
  const { suites } = loadUnits({ repoDir: env('REPO_DIR', '.'), kind: cfg.kind, globs: cfg.suites });
  // List 72h (cheap) to know when each profile first ran; download only the
  // 36h the score reads.
  const artifacts = await listSliceArtifacts({ api: gh, repo: repo(), kind: cfg.kind, since: now - HISTORY_HOURS * HOUR });
  if (artifacts.truncated) console.log('::warning::the artifact list ran out of pages before 72h: older slices are not counted');
  const firstSeen = {};
  for (const a of artifacts) firstSeen[a.profile] = Math.min(firstSeen[a.profile] ?? Infinity, a.createdAt);
  const recent = artifacts.filter((a) => a.createdAt >= now - STALE_HOURS * HOUR);
  const records = await readSliceRecords({ artifacts: recent, download: (id) => gh.downloadArtifact(repo(), id) });
  const result = rollingScore({ records, now, current: suites, profiles: cfg.profiles, reportOnly: cfg.reportOnly, threshold, staleHours: STALE_HOURS, firstSeen });
  // A plan that fails stops every slice; say so in the report and the issue.
  const planResult = env('PLAN_RESULT');
  if (planResult && planResult !== 'success') {
    result.problems.unshift(`this run's plan job ended ${planResult}: no slice ran (see the run)`);
    result.passed = false;
  }
  const body = renderReport({ score: result, profiles: cfg.profiles, reportOnly: cfg.reportOnly, threshold, kind: cfg.kind, runUrl: runUrl() });
  summary(body);
  console.log(`${records.length} slice record(s) from ${recent.length} of ${artifacts.length} artifact(s); ${result.passed ? 'passing' : 'failing'}${result.decided ? '' : ', not every gating cell decided'}`);
  if (env('EVAL_FILE_ISSUE', 'true') !== 'true') return;
  const title = env('EVAL_ISSUE_TITLE') || `Agent evals below ${Number((100 * threshold).toFixed(1))}% (rolling 24h)`;
  const action = await syncIssue({ api: gh, repo: repo(), kind: cfg.kind, title, score: result, body, runUrl: runUrl() });
  console.log(`issue: ${action}`);
}

// The agent-evals run that just completed (workflow_run), re-run once when an
// eval shard lost its runner; see lost-runners.mjs.
async function rerunLost() {
  const runId = Number(env('EVAL_RUN_ID'));
  const attempt = Number(env('EVAL_RUN_ATTEMPT'));
  const maxAttempts = Number(env('EVAL_MAX_ATTEMPTS', '2'));
  if (!(runId > 0) || !(attempt > 0) || !(maxAttempts > 0)) throw new Error('EVAL_RUN_ID, EVAL_RUN_ATTEMPT and EVAL_MAX_ATTEMPTS must be positive integers');
  const out = await rerunLostShards({ api: api(), repo: repo(), runId, attempt, conclusion: env('EVAL_RUN_CONCLUSION'), maxAttempts });
  const url = `${env('GITHUB_SERVER_URL', 'https://github.com')}/${repo()}/actions/runs/${runId}`;
  const lines = out.lost.map((j) => `- [${j.name}](${j.url}): ${j.message}`);
  summary([`${out.rerun ? 'Re-ran the failed jobs of' : 'Did not re-run'} [run ${runId}](${url}) attempt ${attempt}: ${out.reason}.`, ...lines].join('\n'));
  setOutput('rerun', out.rerun);
}

const commands = { plan, gate, record, score, 'rerun-lost': rerunLost };
const cmd = process.argv[2];
if (!commands[cmd]) {
  console.error(`usage: cli.mjs ${Object.keys(commands).join('|')}`);
  process.exit(2);
}
try {
  await commands[cmd]();
} catch (err) {
  console.error(`::error::agent-evals ${cmd}: ${err.message}`);
  process.exit(1);
}
