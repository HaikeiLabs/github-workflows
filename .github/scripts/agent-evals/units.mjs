// Eval suites in a checkout and the units a rotation slices them into.
//
// kind "agent": a suite is a JSON file (or a directory of them) holding
// cases[].id, graded by the agentware eval runner. That runner takes no case
// range, so a unit is a whole suite, weighed by its case count.
// kind "skill": a suite is a directory holding evals/evals.json (evals[].id,
// integers), graded by a skills runner that takes --cases. A unit is one case.
//
// Every suite carries a hash of its content (for a skill, every file in its
// directory), so a changed suite starts a fresh rolling score.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SAFE_PATH = /^[A-Za-z0-9._/-]+$/;

const words = (s) => String(s ?? '').split(/\s+/).filter(Boolean);
// ** spans directories, * and ? stay within one path segment.
const wild = new Map([['**/', '(?:.*/)?'], ['**', '.*'], ['*', '[^/]*'], ['?', '[^/]']]);
export const globRe = (g) => new RegExp(`^${g.split(/(\*\*\/|\*\*|\*|\?)/)
  .map((t) => wild.get(t) ?? t.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('')}$`);

function allPaths(root, dir = '') {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true })
    .filter((e) => e.name !== '.git' && e.name !== 'node_modules')
    .flatMap((e) => {
      const p = dir ? `${dir}/${e.name}` : e.name;
      return e.isDirectory() ? [p, ...allPaths(root, p)] : [p];
    });
}

// The suites the globs select, sorted. A path is a suite when it (or the
// shortest of its parent directories) matches a glob and, for skills, holds
// evals/evals.json.
export function discoverSuites({ repoDir, kind, globs }) {
  const res = words(globs).map((g) => globRe(g.replace(/\/+$/, '')));
  const suiteOf = (file) => {
    const parts = file.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join('/');
      if (res.some((re) => re.test(p))) return p;
    }
    return null;
  };
  const isSuite = (p) => (kind === 'skill'
    ? fs.existsSync(path.join(repoDir, p, 'evals/evals.json'))
    : fs.existsSync(path.join(repoDir, p)));
  return [...new Set(allPaths(repoDir).map(suiteOf).filter(Boolean))].filter(isSuite).sort();
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function hashFiles(repoDir, files) {
  const h = crypto.createHash('sha256');
  for (const f of [...files].sort()) {
    h.update(`${f}\0`);
    h.update(fs.readFileSync(path.join(repoDir, f)));
    h.update('\0');
  }
  return h.digest('hex');
}

function suiteFiles(repoDir, suite, kind) {
  const full = path.join(repoDir, suite);
  if (!fs.statSync(full).isDirectory()) return [suite];
  const files = allPaths(repoDir, suite).filter((p) => fs.statSync(path.join(repoDir, p)).isFile());
  return kind === 'skill' ? files : files.filter((f) => f.endsWith('.json'));
}

function caseIds(repoDir, suite, kind) {
  if (kind === 'skill') {
    const ids = readJson(path.join(repoDir, suite, 'evals/evals.json'))?.evals?.map((e) => e?.id);
    if (!Array.isArray(ids) || !ids.length || !ids.every(Number.isInteger)) {
      throw new Error(`${suite}/evals/evals.json: every eval needs an integer id`);
    }
    return [...new Set(ids)].sort((a, b) => a - b);
  }
  const ids = suiteFiles(repoDir, suite, kind).flatMap((f) => readJson(path.join(repoDir, f))?.cases?.map((c) => c?.id) ?? []);
  if (!ids.length || !ids.every((id) => typeof id === 'string' && id)) throw new Error(`${suite}: every case needs a string id`);
  return ids;
}

// { suites: [{suite, hash, ids}], units: [{suite, ids, weight}] }
export function loadUnits({ repoDir, kind, globs }) {
  if (kind !== 'agent' && kind !== 'skill') throw new Error(`kind must be agent or skill, got ${kind}`);
  const suites = discoverSuites({ repoDir, kind, globs }).map((suite) => {
    if (!SAFE_PATH.test(suite)) throw new Error(`suite path ${JSON.stringify(suite)} has characters other than A-Za-z0-9._/-`);
    return { suite, hash: hashFiles(repoDir, suiteFiles(repoDir, suite, kind)), ids: caseIds(repoDir, suite, kind) };
  });
  const units = suites.flatMap((s) => (kind === 'skill'
    ? s.ids.map((id) => ({ suite: s.suite, ids: [id], weight: 1 }))
    : [{ suite: s.suite, ids: s.ids, weight: s.ids.length }]));
  return { suites, units };
}
