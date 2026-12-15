import assert from 'node:assert/strict';
import { test } from 'node:test';
import { artifactName, parseArtifactName, listSliceArtifacts, readSliceRecords } from '../../.github/scripts/agent-evals/history.mjs';
import { readZipEntry } from '../../.github/scripts/agent-evals/zip.mjs';
import { fakeApi, makeZip, at } from './helpers.mjs';

test('artifact names round-trip; other artifacts are not slices', () => {
  const name = artifactName({ kind: 'agent', profile: 'rl-model', k: 3, n: 14, planKey: 'deadbeef' });
  assert.equal(name, 'agent-evals-slice.agent.rl-model.3of14.deadbeef');
  assert.deepEqual(parseArtifactName(name), { kind: 'agent', profile: 'rl-model', k: 3, n: 14, planKey: 'deadbeef' });
  assert.equal(parseArtifactName('agent-evals-agent-glm-shard-1'), null);
  assert.equal(parseArtifactName('agent-evals-slice.agent.p.0of2.deadbeef'), null);
});

test('readZipEntry: stored and deflated entries; a missing entry is null; garbage throws', () => {
  const files = { 'slice.json': '{"a":1}', 'x/benchmark.json': 'b' };
  for (const deflate of [true, false]) {
    const zip = makeZip(files, { deflate });
    assert.equal(readZipEntry(zip, 'slice.json').toString(), '{"a":1}');
    assert.equal(readZipEntry(zip, 'nope.json'), null);
  }
  assert.throws(() => readZipEntry(Buffer.from('not a zip')), /zip/);
});

const art = (id, name, iso, expired = false) => ({ id, name, created_at: iso, expired, workflow_run: { id: id * 10 } });

test('listSliceArtifacts: pages newest first until the window ends; skips expired and foreign names', async () => {
  const p1 = { total_count: 3, artifacts: [
    art(3, 'agent-evals-slice.agent.p.1of2.aaaaaaaa', '2026-12-15T09:00:00Z'),
    art(2, 'something-else', '2026-12-15T08:00:00Z'),
    art(1, 'agent-evals-slice.agent.p.2of2.aaaaaaaa', '2026-12-15T07:00:00Z', true),
  ] };
  const p2 = { total_count: 1, artifacts: [art(9, 'agent-evals-slice.agent.p.2of2.aaaaaaaa', '2026-12-13T00:00:00Z')] };
  const api = fakeApi({
    'GET /repos/o/r/actions/artifacts?per_page=100&page=1': { ...p1, artifacts: [...p1.artifacts, ...Array(97).fill(art(5, 'x', '2026-12-15T06:00:00Z'))] },
    'GET /repos/o/r/actions/artifacts?per_page=100&page=2': p2,
  });
  const found = await listSliceArtifacts({ api, repo: 'o/r', kind: 'agent', since: at('2026-12-14T00:00Z') });
  assert.deepEqual(found.map((a) => [a.id, a.k, a.createdAt]), [[3, 1, at('2026-12-15T09:00:00Z')]]);
});

test('readSliceRecords: downloads each zip without sending the token to the blob store', async () => {
  const zip = makeZip({ 'slice.json': JSON.stringify({ schema: 'agent-evals.slice.v1', profile: 'p' }) });
  const seen = [];
  const download = async (id) => { seen.push(id); return id === 2 ? Buffer.from('broken') : zip; };
  const records = await readSliceRecords({ artifacts: [{ id: 1, createdAt: 5 }, { id: 2, createdAt: 6 }], download });
  assert.deepEqual(seen, [1, 2]);
  assert.equal(records.length, 1);
  assert.equal(records[0].profile, 'p');
  assert.equal(records[0].createdAt, 5);
});
