import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MockHarness } from '../src/adapters/mock/mockHarness.js';
import { JsonlStore, LoopGraphSupervisor } from '../src/core/index.js';
import type { GraphSpec, HarnessAdapter, HarnessResult, WorkUnit } from '../src/core/index.js';

const graph: GraphSpec = {
  id: 'rsi-solver',
  nodes: [
    { id: 'execute', kind: 'execute' },
    { id: 'verify', kind: 'verify' },
    { id: 'gate', kind: 'gate', prompt: 'ship?' },
    { id: 'promote', kind: 'promote', targetStage: 'released' },
  ],
  edges: [
    { from: 'start', to: 'execute', when: 'always' },
    { from: 'execute', to: 'verify', when: 'always' },
    { from: 'verify', to: 'gate', when: 'pass' },
    { from: 'verify', to: 'execute', when: 'fail' },
    { from: 'gate', to: 'promote', when: 'pass' },
    { from: 'gate', to: 'execute', when: 'fail' },
    { from: 'promote', to: 'end', when: 'always' },
  ],
};

async function tempStore(): Promise<{ store: JsonlStore; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'loopgraph-test-'));
  return { store: new JsonlStore(dir, graph.id), dir };
}

test('full happy path: execute → verify → HITL → promote → released', async () => {
  const { store, dir } = await tempStore();
  try {
    const sup = await LoopGraphSupervisor.create({
      graph,
      harness: new MockHarness({ threshold: 0.8, qualityStep: 0.5 }),
      store,
    });
    const mid = await sup.start();
    assert.equal(mid.status, 'awaiting_hitl');
    assert.equal(mid.currentIteration, 2);
    assert.equal(mid.currentStage, 'verified');
    assert.equal(mid.nodes.execute.status, 'completed');

    const done = await sup.approve('ship it');
    assert.equal(done.status, 'completed');
    assert.equal(done.currentStage, 'released');
    assert.deepEqual(
      done.versions.map((v) => v.stage),
      ['verified', 'released'],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pause + resume halts at the next node boundary', async () => {
  const { store, dir } = await tempStore();
  try {
    const sup = await LoopGraphSupervisor.create({
      graph,
      harness: new MockHarness({ threshold: 0.8, qualityStep: 0.5 }),
      store,
    });
    await sup.pause();
    const paused = await sup.start();
    assert.equal(paused.status, 'paused');
    assert.equal(paused.cursorNodeId, 'verify');
    assert.equal(paused.nodes.execute.status, 'completed');

    const resumed = await sup.resume();
    assert.equal(resumed.status, 'awaiting_hitl');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rollback reverts a node to pending, then resume re-runs it', async () => {
  const { store, dir } = await tempStore();
  try {
    const sup = await LoopGraphSupervisor.create({
      graph,
      harness: new MockHarness({ threshold: 0.8, qualityStep: 0.5 }),
      store,
    });
    await sup.start();
    assert.equal(sup.snapshot.status, 'awaiting_hitl');

    const rolled = await sup.rollback('gate');
    assert.equal(rolled.status, 'rolled_back');
    assert.equal(rolled.nodes.gate.status, 'pending');
    assert.equal(rolled.cursorNodeId, 'gate');

    const resumed = await sup.resume();
    assert.equal(resumed.status, 'awaiting_hitl');

    const done = await sup.approve();
    assert.equal(done.status, 'completed');
    assert.equal(done.currentStage, 'released');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('crash recovery: load() reconstructs exact state from disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loopgraph-test-'));
  const store = new JsonlStore(dir, graph.id);
  try {
    const sup = await LoopGraphSupervisor.create({
      graph,
      harness: new MockHarness({ threshold: 0.8, qualityStep: 0.5 }),
      store,
    });
    await sup.start(); // stops at HITL, iteration 2

    // Simulate a fresh process: new store + new harness instance, same dir.
    const recovered = await LoopGraphSupervisor.load({
      graph,
      harness: new MockHarness({ threshold: 0.8, qualityStep: 0.5 }),
      store: new JsonlStore(dir, graph.id),
    });
    assert.equal(recovered.snapshot.status, 'awaiting_hitl');
    assert.equal(recovered.snapshot.currentIteration, 2);
    assert.equal(recovered.snapshot.currentStage, 'verified');

    const done = await recovered.approve();
    assert.equal(done.status, 'completed');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('iteration cap stops an unbounded loop with a failed status', async () => {
  const { store, dir } = await tempStore();
  // A verify that never passes → the loop would never terminate without the cap.
  const neverPass: HarnessAdapter = {
    name: 'never-pass',
    async run(unit: WorkUnit): Promise<HarnessResult> {
      if (unit.kind === 'execute') {
        return { execute: { ok: true, artifact: { quality: 0 } } };
      }
      return { verify: { ok: false, score: 0 } };
    },
  };
  try {
    const sup = await LoopGraphSupervisor.create({
      graph,
      harness: neverPass,
      store,
      maxIterations: 3,
    });
    const done = await sup.start();
    assert.equal(done.status, 'failed');
    assert.equal(done.currentIteration, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test('reload preserves only active targets through successive rollbacks', async (t) => {
  const { store, dir } = await tempStore();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const opts = { graph, store, harness: new MockHarness({ threshold: 0.5, qualityStep: 0.5 }) };
  const snapshotPath = join(dir, `${graph.id}.snapshots.jsonl`);
  let run = await LoopGraphSupervisor.create(opts);
  await run.start();
  const original = await readFile(snapshotPath, 'utf8');
  await run.rollback('execute');
  await assert.rejects(run.rollback('verify'), /no checkpoint found/);
  await run.pause(); // Same event sequence; not itself another rollback.
  run = await LoopGraphSupervisor.load(opts);
  assert.equal(run.snapshot.cursorNodeId, 'execute');
  assert.equal('rollbackTarget' in run.snapshot, false);
  await assert.rejects(run.rollback('verify'), /no checkpoint found/);
  await run.resume();
  run = await LoopGraphSupervisor.load(opts);
  assert.equal((await run.rollback('verify')).cursorNodeId, 'verify');
  await run.rollback('execute');
  await assert.rejects((await LoopGraphSupervisor.load(opts)).rollback('verify'), /no checkpoint found/);
  assert.ok((await readFile(snapshotPath, 'utf8')).startsWith(original));
});

test('an audit-only rollback does not affect committed checkpoint eligibility', async (t) => {
  const { store, dir } = await tempStore();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const opts = { graph, store, harness: new MockHarness({ threshold: 0.5, qualityStep: 0.5 }) };
  const run = await LoopGraphSupervisor.create(opts);
  await run.start();
  const snapshotPath = join(dir, `${graph.id}.snapshots.jsonl`);
  const committed = await readFile(snapshotPath, 'utf8');
  await run.rollback('execute');
  // Simulate the audit write succeeding while the corresponding snapshot did not.
  await writeFile(snapshotPath, committed);
  const audit = await readFile(join(dir, `${graph.id}.events.jsonl`), 'utf8');
  const restored = await LoopGraphSupervisor.load(opts);
  assert.equal(restored.snapshot.status, 'awaiting_hitl');
  assert.equal(await readFile(join(dir, `${graph.id}.events.jsonl`), 'utf8'), audit);
  assert.equal((await restored.rollback('verify')).cursorNodeId, 'verify');
});

test('legacy rollback loads its projection without restoring ambiguous older targets', async (t) => {
  const { store, dir } = await tempStore();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const opts = { graph, store, harness: new MockHarness({ threshold: 0.5, qualityStep: 0.5 }) };
  const run = await LoopGraphSupervisor.create(opts);
  await run.start();
  await run.rollback('execute');
  const path = join(dir, `${graph.id}.snapshots.jsonl`);
  const raw = await readFile(path, 'utf8');
  const legacy = raw.trimEnd().split('\n').map((line) => {
    const row = JSON.parse(line);
    delete row.rollbackTarget;
    return JSON.stringify(row);
  }).join('\n') + '\n';
  await writeFile(path, legacy);
  const restored = await LoopGraphSupervisor.load(opts);
  assert.equal(restored.snapshot.status, 'rolled_back');
  assert.equal(restored.snapshot.cursorNodeId, 'execute');
  await assert.rejects(restored.rollback('verify'), /no checkpoint found/);
  assert.equal(await readFile(path, 'utf8'), legacy);
  assert.equal((await restored.rollback('execute')).cursorNodeId, 'execute');
  assert.equal((await LoopGraphSupervisor.load(opts)).snapshot.cursorNodeId, 'execute');
});
