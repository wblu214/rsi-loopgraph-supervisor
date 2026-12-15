import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

for (const kind of ['unterminated tail', 'interior record'] as const) {
  test(`load reports a malformed snapshot ${kind} and preserves both files`, async (t) => {
    const { store, dir } = await tempStore();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const options = { graph, harness: new MockHarness({ threshold: 0.8, qualityStep: 0.5 }), store };
    const sup = await LoopGraphSupervisor.create(options);
    await sup.start();
    const path = join(dir, `${graph.id}.snapshots.jsonl`);
    const eventsPath = join(dir, `${graph.id}.events.jsonl`);
    const original = await readFile(path, 'utf8');
    const events = await readFile(eventsPath, 'utf8');
    const lines = original.trimEnd().split('\n');
    assert.ok(lines.length > 1);
    const invalid = '{"partial":';
    if (kind === 'unterminated tail') {
      await appendFile(path, invalid);
    } else {
      await writeFile(path, [lines[0], '', invalid, ...lines.slice(1), ''].join('\n'));
    }
    const changed = await readFile(path, 'utf8');
    await assert.rejects(LoopGraphSupervisor.load(options), kind === 'unterminated tail'
      ? new RegExp(`Invalid unterminated snapshot record at line ${lines.length + 1};.*no snapshot data was changed`)
      : /Invalid snapshot record at line 3;.*no snapshot data was changed/);
    assert.equal(await readFile(path, 'utf8'), changed);
    assert.equal(await readFile(eventsPath, 'utf8'), events);
    await writeFile(path, original.trimEnd()); // Complete final record without LF is valid.
    const recovered = await LoopGraphSupervisor.load(options);
    assert.deepEqual(recovered.snapshot, JSON.parse(lines[lines.length - 1]));
  });
}
