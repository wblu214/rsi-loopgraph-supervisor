import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { MockHarness } from '../src/adapters/mock/mockHarness.js';
import { JsonlStore, LoopGraphSupervisor } from '../src/core/index.js';
import { mockOptions, rsiGraph } from '../src/demo/graph.js';
import { dashboardRun } from '../src/web/dashboardRun.js';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'loopgraph-dashboard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = { graph: rsiGraph, harness: new MockHarness(mockOptions) };
  const opts = { ...options, store: new JsonlStore(dir, rsiGraph.id) };
  return { dir, opts };
}

test('simultaneous dashboard reads initialize one run on a fresh directory', async (t) => {
  const { opts } = await fixture(t);
  const run = dashboardRun(opts);
  const [state, events] = await Promise.all([run.get(), run.get()]);
  assert.equal(state, events);
  assert.equal((await opts.store.readSnapshots()).length, 1);
  assert.equal((await opts.store.readEvents()).length, 1);
});

test('an existing dashboard run is recovered without a second creation event', async (t) => {
  const { opts } = await fixture(t);
  const initial = await LoopGraphSupervisor.create(opts);
  await initial.start();
  const events = await opts.store.readEvents();
  const reopened = await dashboardRun(opts).get();
  assert.deepEqual(reopened.snapshot, initial.snapshot);
  assert.deepEqual(await opts.store.readEvents(), events);
});

test('a dashboard load failure propagates without clearing or writing', async (t) => {
  const { opts } = await fixture(t);
  await LoopGraphSupervisor.create(opts);
  const snapshotRead = opts.store.readSnapshots.bind(opts.store);
  const error = Object.assign(new Error('transient I/O error'), { code: 'EIO' });
  const rejectMutation = async () => { assert.fail('A failed dashboard read must not mutate storage'); };
  opts.store.readSnapshots = async () => { throw error; };
  opts.store.clear = rejectMutation;
  opts.store.appendEvents = rejectMutation;
  opts.store.appendSnapshot = rejectMutation;
  const run = dashboardRun(opts);
  await assert.rejects(run.get(), (err) => err === error);
  opts.store.readSnapshots = snapshotRead;
  assert.equal((await run.get()).snapshot.status, 'idle');
});

test('an audit-only directory is not treated as fresh storage', async (t) => {
  const { dir, opts } = await fixture(t);
  const existing = await LoopGraphSupervisor.create(opts);
  const path = join(dir, rsiGraph.id + '.events.jsonl');
  const audit = await readFile(path);
  await rm(join(dir, rsiGraph.id + '.snapshots.jsonl'));
  opts.store.clear = async () => { assert.fail('Audit must not be cleared'); };
  await assert.rejects(dashboardRun(opts).get(), /no persisted snapshots/);
  assert.deepEqual(await readFile(path), audit);
  assert.equal((await opts.store.readEvents())[0].payload.runId, existing.snapshot.runId);
});

test('an empty checkpoint file does not permit reinitialization', async (t) => {
  const { dir, opts } = await fixture(t);
  const path = join(dir, rsiGraph.id + '.snapshots.jsonl');
  await writeFile(path, '');
  await assert.rejects(dashboardRun(opts).get(), /no persisted snapshots/);
  assert.equal(await readFile(path, 'utf8'), '');
  assert.deepEqual(await opts.store.readEvents(), []);
});

test('explicit reset still starts a new run after an in-flight initial read', async (t) => {
  const { opts } = await fixture(t);
  const run = dashboardRun(opts);
  const originalPromise = run.get();
  const replacementPromise = run.reset();
  const [original, replacement] = await Promise.all([originalPromise, replacementPromise]);
  assert.notEqual(replacement.snapshot.runId, original.snapshot.runId);
  assert.equal((await opts.store.readSnapshots()).length, 1);
  assert.equal((await opts.store.readEvents()).length, 1);
  assert.equal(await run.get(), replacement);
});
