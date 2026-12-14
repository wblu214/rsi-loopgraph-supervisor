import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JsonlStore } from '../src/core/store.js';
import type { LoopEvent, SupervisorSnapshot } from '../src/core/types.js';

const event: LoopEvent = { seq: 1, ts: 1, type: 'run/created', payload: { label: '检查点' } };
const snapshot: SupervisorSnapshot = {
  runId: 'run', graphId: 'graph', status: 'running', currentStage: 'draft',
  currentIteration: 1, cursorNodeId: 'draft', pauseRequested: false,
  nodes: {}, versions: [], lastEventSeq: 1, startedAt: 1, updatedAt: 1,
};

for (const suffix of ['', '\n', '\r\n']) {
  test(`events remain separate on append after suffix ${JSON.stringify(suffix)}`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'loopgraph-events-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'run.events.jsonl');
    const next = [{ ...event, seq: 2 }, { ...event, seq: 3 }];
    await writeFile(path, JSON.stringify(event) + suffix);
    const store = new JsonlStore(dir, 'run');
    assert.deepEqual(await store.readEvents(), [event]);
    await store.appendEvents(next);
    assert.deepEqual(await new JsonlStore(dir, 'run').readEvents(), [event, ...next]);
    assert.equal(await readFile(path, 'utf8'), JSON.stringify(event) + (suffix || '\n') +
      next.map((row) => JSON.stringify(row) + '\n').join(''));
  });
}

test('a complete snapshot without a final newline is preserved on append', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loopgraph-snapshots-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'run.snapshots.jsonl'), JSON.stringify(snapshot));
  const store = new JsonlStore(dir, 'run');
  assert.deepEqual(await store.readSnapshots(), [snapshot]);
  const next = { ...snapshot, updatedAt: 2 };
  await store.appendSnapshot(next);
  assert.deepEqual(await new JsonlStore(dir, 'run').readSnapshots(), [snapshot, next]);
});

test('an incomplete final record is not modified by append', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loopgraph-partial-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'run.events.jsonl');
  const original = JSON.stringify(event) + '\n{"seq":';
  await writeFile(path, original);
  await assert.rejects(new JsonlStore(dir, 'run').appendEvents([{ ...event, seq: 3 }]), /Incomplete JSONL tail/);
  assert.equal(await readFile(path, 'utf8'), original);
});
