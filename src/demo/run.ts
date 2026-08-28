/**
 * Runnable demo — the whole LoopGraph Supervisor lifecycle, deterministically,
 * with NO LLM and NO credentials.
 *
 * Run with:  npm run demo
 *
 * It narrates, step by step, how the supervisor makes an RSI loop observable,
 * pausable, resumable, rollbackable, HITL-gated, version-promoted, and
 * persistently recoverable — all on the harness-neutral core + mock adapter.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LoopGraphSupervisor, JsonlStore } from '../core/index.js';
import { MockHarness } from '../adapters/mock/mockHarness.js';
import type { GraphSpec, SupervisorSnapshot } from '../core/types.js';

const graph: GraphSpec = {
  id: 'rsi-solver',
  name: 'RSI loop: solve → verify → human sign-off → promote',
  nodes: [
    { id: 'execute', kind: 'execute', label: 'Generate / improve artifact' },
    { id: 'verify', kind: 'verify', label: 'Verify quality' },
    { id: 'gate', kind: 'gate', label: 'Human sign-off', prompt: 'Ship this revision?' },
    { id: 'promote', kind: 'promote', label: 'Promote to released', targetStage: 'released' },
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

const section = (title: string): void => {
  console.log('\n' + '═'.repeat(72));
  console.log('  ' + title);
  console.log('═'.repeat(72));
};

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'loopgraph-demo-'));
  const store = new JsonlStore(dir, graph.id);
  const harness = new MockHarness({ threshold: 0.8, qualityStep: 0.5 });

  console.log('LoopGraph Supervisor — runnable MVP demo (harness = mock, deterministic)');
  console.log(`Graph: ${graph.name}`);
  console.log('Mock harness: quality = iteration × 0.5; verify passes at quality ≥ 0.8');

  // -------------------------------------------------------------------------
  section('1. CREATE — build the supervisor');
  const sup = await LoopGraphSupervisor.create({ graph, harness, store, maxIterations: 5 });
  console.log(`created runId = ${sup.snapshot.runId}`);
  printSnapshot(sup.snapshot, 'initial');

  // -------------------------------------------------------------------------
  section('2. PAUSE + START — run one node, then pause at the next boundary');
  await sup.pause(); // request pause before starting
  await sup.start(); // runs `execute` (iteration 1), then pauses before `verify`
  console.log('pause() then start() → one node ran, then the supervisor paused.');
  printSnapshot(sup.snapshot, 'paused');

  // -------------------------------------------------------------------------
  section('3. ROLLBACK — rewind the `execute` node back to pending');
  await sup.rollback('execute');
  console.log('rollback("execute") → the completed execute node is pending again.');
  printSnapshot(sup.snapshot, 'rolled back');

  // -------------------------------------------------------------------------
  section('4. RESUME — run to the first HITL gate (two RSI iterations)');
  await sup.resume();
  console.log('resume() → execute(1) fail → execute(2) pass → gate. Iteration 2 is awaiting a human.');
  printSnapshot(sup.snapshot, 'awaiting HITL');

  // -------------------------------------------------------------------------
  section('5. HITL REJECT — human rejects, loop continues to iteration 3');
  await sup.reject('not polished enough');
  console.log('reject("not polished enough") → verify(2) work re-enters the loop → iteration 3 passes.');
  printSnapshot(sup.snapshot, 'awaiting HITL (iteration 3)');

  // -------------------------------------------------------------------------
  section('6. CRASH RECOVERY — simulate a restart, reload from disk');
  // A fresh process would create a fresh store + harness and call load().
  const recovered = await LoopGraphSupervisor.load({
    graph,
    harness: new MockHarness({ threshold: 0.8, qualityStep: 0.5 }),
    store: new JsonlStore(dir, graph.id),
    maxIterations: 5,
  });
  console.log('load() reconstructed the exact pre-crash state (awaiting HITL, iteration 3):');
  printSnapshot(recovered.snapshot, 'recovered');

  // -------------------------------------------------------------------------
  section('7. HITL APPROVE → version promotion → completed');
  await recovered.approve('ship it');
  console.log('approve("ship it") → gate passes → promote → released.');
  printSnapshot(recovered.snapshot, 'completed');

  // -------------------------------------------------------------------------
  section('8. OBSERVABILITY — audit log & version history');
  const events = await recovered.audit();
  console.log(`append-only audit log: ${events.length} events`);
  for (const e of events) {
    const extra = e.payload && 'nodeId' in e.payload ? ` node=${String(e.payload.nodeId)}` : '';
    console.log(`  #${String(e.seq).padStart(3)}  ${e.type}${extra}`);
  }
  console.log('\nversion history (版本晋级):');
  for (const v of recovered.snapshot.versions) {
    console.log(`  ${v.stage.padEnd(9)} iter=${v.iteration} node=${v.nodeId}`);
  }

  await rm(dir, { recursive: true, force: true });
  console.log('\n✅ demo complete.');
}

function printSnapshot(s: SupervisorSnapshot, label: string): void {
  const artifact = s.currentArtifact as { quality?: number; revision?: number } | undefined;
  console.log(
    `  [${label}] status=${s.status} stage=${s.currentStage} iteration=${s.currentIteration} ` +
      `cursor=${s.cursorNodeId ?? '-'} pauseRequested=${s.pauseRequested} ` +
      `artifact=${artifact ? `rev${artifact.revision}@q${artifact.quality}` : '-'}`,
  );
  for (const n of Object.values(s.nodes)) {
    const detail =
      n.kind === 'verify'
        ? `score=${n.score ?? '-'}`
        : n.kind === 'gate'
          ? `decision=${n.decision ?? '-'}`
          : n.kind === 'execute'
            ? `rev=${(n.artifact as { revision?: number } | undefined)?.revision ?? '-'}`
            : '';
    console.log(`     node ${n.id.padEnd(8)} kind=${n.kind.padEnd(8)} status=${n.status.padEnd(13)} ${detail}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
