/**
 * LoopGraph Supervisor — the core state machine.
 *
 * Responsibilities (and nothing more):
 *   1. Walk a `GraphSpec` node-by-node, following conditional edges.
 *   2. Hand each `execute` / `verify` node to the `HarnessAdapter`.
 *   3. Halt at `gate` nodes for human-in-the-loop, at pause requests, and at
 *      iteration/terminal boundaries.
 *   4. Persist a checkpoint snapshot at every boundary (recovery + rollback)
 *      and append an audit event for every transition (observability).
 *
 * The engine is harness-neutral: it only imports `./types.js`, `./store.js`,
 * and `./harness.js`. It never imports DeepSeek Harness.
 */

import { randomUUID } from 'node:crypto';
import type { HarnessAdapter } from './harness.js';
import type { SnapshotRecord, Storage } from './store.js';
import {
  EDGE_END,
  EDGE_START,
  nextStage,
  type EventType,
  type GraphSpec,
  type LoopEvent,
  type NodeSpec,
  type Stage,
  type SupervisorSnapshot,
  type VersionRecord,
  type WorkUnit,
} from './types.js';

export interface SupervisorOptions {
  graph: GraphSpec;
  harness: HarnessAdapter;
  store: Storage;
  runId?: string;
  /** Cap on RSI loop iterations to prevent unbounded recursion. */
  maxIterations?: number;
}

export interface LoadOptions {
  graph: GraphSpec;
  harness: HarnessAdapter;
  store: Storage;
  maxIterations?: number;
}

const DEFAULT_MAX_ITERATIONS = 100;

type Checkpoint = { snapshot: SupervisorSnapshot; ordinal: number };

function restoreCheckpoints(records: SnapshotRecord[]): Checkpoint[] {
  const active: Checkpoint[] = [];
  for (const [ordinal, { rollbackTarget, ...snapshot }] of records.entries()) {
    if (rollbackTarget === undefined && snapshot.status === 'rolled_back') {
      // A legacy rollback does not identify the committed target. Keep its
      // projection, but do not offer any earlier, possibly discarded records.
      active.length = 0;
    } else if (rollbackTarget !== undefined && rollbackTarget !== null) {
      const index = active.findIndex((point) => point.ordinal === rollbackTarget);
      if (index < 0 || active[index].snapshot.runId !== snapshot.runId) {
        throw new Error(`Invalid rollback target in snapshot record ${ordinal + 1}.`);
      }
      active.length = index + 1;
    }
    active.push({ snapshot, ordinal });
  }
  return active;
}

export class LoopGraphSupervisor {
  private readonly graph: GraphSpec;
  private readonly harness: HarnessAdapter;
  private readonly store: Storage;
  private readonly maxIterations: number;

  private state: SupervisorSnapshot;
  private seq: number;
  /** All snapshots seen so far, in order (rollback points + current). */
  private checkpoints: Checkpoint[];
  private nextSnapshotOrdinal: number;

  private constructor(
    opts: SupervisorOptions,
    initial: SupervisorSnapshot,
    checkpoints: Checkpoint[],
    nextSnapshotOrdinal: number,
  ) {
    this.graph = opts.graph;
    this.harness = opts.harness;
    this.store = opts.store;
    this.maxIterations = opts.maxIterations ?? DEFAULT_MAX_ITERATIONS;
    this.state = initial;
    this.seq = initial.lastEventSeq;
    this.checkpoints = checkpoints;
    this.nextSnapshotOrdinal = nextSnapshotOrdinal;
  }

  // ---------------------------------------------------------------------------
  // Factories
  // ---------------------------------------------------------------------------

  static async create(opts: SupervisorOptions): Promise<LoopGraphSupervisor> {
    validateGraph(opts.graph);
    await opts.store.clear();
    const runId = opts.runId ?? `${opts.graph.id}-${randomUUID().slice(0, 8)}`;
    const base = makeInitialSnapshot(opts.graph, runId);
    const sup = new LoopGraphSupervisor(opts, base, [], 0);
    await sup.emit('run/created', { runId, graphId: opts.graph.id });
    await sup.persist();
    return sup;
  }

  static async load(opts: LoadOptions): Promise<LoopGraphSupervisor> {
    validateGraph(opts.graph);
    const snapshots = await opts.store.readSnapshots();
    if (snapshots.length === 0) {
      throw new Error(
        `LoopGraphSupervisor.load: no persisted snapshots for graph "${opts.graph.id}". ` +
          `Use create() for a fresh run.`,
      );
    }
    const latest = snapshots[snapshots.length - 1];
    if (latest.graphId !== opts.graph.id) {
      throw new Error(
        `LoopGraphSupervisor.load: persisted graphId "${latest.graphId}" does not match ` +
          `supplied graphId "${opts.graph.id}".`,
      );
    }
    const checkpoints = restoreCheckpoints(snapshots);
    const sup = new LoopGraphSupervisor(opts, checkpoints[checkpoints.length - 1].snapshot, checkpoints, snapshots.length);
    return sup;
  }

  // ---------------------------------------------------------------------------
  // Observability
  // ---------------------------------------------------------------------------

  /** The current projection. Treat as read-only. */
  get snapshot(): SupervisorSnapshot {
    return this.state;
  }

  /** The full append-only audit trail, oldest first. */
  async audit(): Promise<LoopEvent[]> {
    return this.store.readEvents();
  }

  // ---------------------------------------------------------------------------
  // Control surface
  // ---------------------------------------------------------------------------

  /** Start a fresh run and drive until a halt point (pause / HITL / terminal). */
  async start(): Promise<SupervisorSnapshot> {
    this.assertStatus('idle');
    this.state.status = 'running';
    this.state.startedAt = Date.now();
    await this.emit('run/started', {});
    await this.persist();
    return this.drive();
  }

  /** Request a pause. Takes effect at the next node boundary. */
  async pause(): Promise<SupervisorSnapshot> {
    this.state.pauseRequested = true;
    await this.persist();
    return this.state;
  }

  /** Resume from `paused` or `rolled_back`. */
  async resume(): Promise<SupervisorSnapshot> {
    if (this.state.status === 'paused' || this.state.status === 'rolled_back') {
      this.state.pauseRequested = false;
      this.state.status = 'running';
      await this.emit('resumed', {});
      await this.persist();
      return this.drive();
    }
    if (this.state.status === 'awaiting_hitl') {
      throw new Error('resume() cannot decide a gate; call approve() or reject() first.');
    }
    if (this.state.status === 'completed' || this.state.status === 'failed') {
      return this.state;
    }
    throw new Error(`resume() from status "${this.state.status}" is not supported.`);
  }

  /** Human approves the current HITL gate. */
  async approve(note?: string): Promise<SupervisorSnapshot> {
    return this.decideGate('approve', note);
  }

  /** Human rejects the current HITL gate (sends the loop back for rework). */
  async reject(reason?: string): Promise<SupervisorSnapshot> {
    return this.decideGate('reject', reason);
  }

  /**
   * Roll back to the checkpoint taken just before `nodeId`'s most recent
   * execution (leaving it pending). With no `nodeId`, rolls back to the most
   * recent node-boundary checkpoint.
   */
  async rollback(nodeId?: string): Promise<SupervisorSnapshot> {
    const idx = this.pickRollbackIndex(nodeId);
    if (idx < 0) {
      throw new Error(
        `rollback: no checkpoint found${nodeId ? ` for node "${nodeId}"` : ''}.`,
      );
    }
    const { snapshot: target, ordinal } = this.checkpoints[idx];
    const wasAtSeq = this.state.lastEventSeq;
    // Revert the projection and drop forward in-memory checkpoints.
    this.state = cloneSnapshot(target);
    this.checkpoints = this.checkpoints.slice(0, idx + 1);
    this.state.status = 'rolled_back';
    this.state.updatedAt = Date.now();
    // `seq` stays monotonic: the audit log is append-only and never rewound.
    await this.emit('rolled_back', {
      nodeId: nodeId ?? this.state.cursorNodeId,
      restoredFromSeq: target.lastEventSeq,
      wasAtSeq,
    });
    await this.persist(ordinal);
    return this.state;
  }

  // ---------------------------------------------------------------------------
  // Internals — driving
  // ---------------------------------------------------------------------------

  private async drive(): Promise<SupervisorSnapshot> {
    for (;;) {
      if (this.state.status !== 'running') return this.state;

      const nodeId = this.state.cursorNodeId ?? this.initialNodeId();
      if (!nodeId) return this.finish();
      this.state.cursorNodeId = nodeId;

      await this.runNode(nodeId);

      // A node may halt the run (gate, failure, finish).
      if (this.state.status !== 'running') return this.state;

      // Pause takes effect at the NEXT node boundary (after the node just ran).
      if (this.state.pauseRequested) {
        this.state.status = 'paused';
        await this.emit('paused', { cursorNodeId: this.state.cursorNodeId });
        await this.persist();
        return this.state;
      }
    }
  }

  private async runNode(nodeId: string): Promise<void> {
    const spec = requireNode(this.graph, nodeId);
    const node = this.state.nodes[nodeId];

    // Checkpoint BEFORE executing — this is the rollback point.
    node.status = 'pending';
    await this.emit('checkpoint', { nodeId });
    await this.persist();

    node.status = 'running';
    node.iteration = this.state.currentIteration;
    await this.emit('node/started', { nodeId, kind: spec.kind });
    await this.persist();

    if (spec.kind === 'gate') {
      node.status = 'awaiting_hitl';
      this.state.status = 'awaiting_hitl';
      await this.emit('gate/requested', { nodeId, prompt: spec.prompt ?? '' });
      await this.persist();
      return; // cursor stays on the gate; resolution happens via decideGate()
    }

    if (spec.kind === 'promote') {
      const target = spec.targetStage ?? nextStage(this.state.currentStage);
      node.stage = target ?? this.state.currentStage;
      node.status = 'completed';
      if (target) await this.promoteTo(target, nodeId);
      await this.emit('node/completed', { nodeId, ok: true });
      await this.persist();
      await this.advance(nodeId, true);
      return;
    }

    // execute / verify → delegate to the harness
    const unit: WorkUnit = {
      runId: this.state.runId,
      nodeId,
      kind: spec.kind,
      task: spec.task ?? '',
      stage: this.state.currentStage,
      iteration: this.state.currentIteration,
      artifact: this.state.currentArtifact,
    };

    try {
      const result = await this.harness.run(unit);
      if (spec.kind === 'execute') {
        const ex = result.execute;
        if (!ex) throw new Error(`harness "${this.harness.name}" returned no execute result`);
        node.artifact = ex.artifact;
        node.note = ex.note;
        node.status = 'completed';
        node.stage = this.state.currentStage;
        if (ex.ok !== false) this.state.currentArtifact = ex.artifact;
        await this.emit('node/completed', { nodeId, ok: ex.ok !== false });
        await this.persist();
        await this.advance(nodeId, ex.ok !== false);
      } else {
        const v = result.verify;
        if (!v) throw new Error(`harness "${this.harness.name}" returned no verify result`);
        const ok = v.ok === true;
        node.score = v.score;
        node.note = v.reason;
        node.status = 'completed';
        node.stage = this.state.currentStage;
        if (ok && this.state.currentStage === 'draft') {
          node.stage = 'verified';
          await this.promoteTo('verified', nodeId);
        }
        await this.emit('node/completed', { nodeId, ok, score: v.score });
        await this.persist();
        await this.advance(nodeId, ok);
      }
    } catch (err) {
      node.status = 'failed';
      node.error = err instanceof Error ? err.message : String(err);
      this.state.status = 'failed';
      await this.emit('node/failed', { nodeId, error: node.error });
      await this.persist();
      await this.advance(nodeId, false);
    }
  }

  private async decideGate(
    decision: 'approve' | 'reject',
    note?: string,
  ): Promise<SupervisorSnapshot> {
    this.assertStatus('awaiting_hitl');
    const nodeId = this.state.cursorNodeId;
    if (!nodeId) throw new Error('decideGate: no gate node is pending.');
    const node = this.state.nodes[nodeId];
    node.decision = decision;
    node.decisionNote = note;
    node.status = 'completed';
    if (decision === 'reject') {
      node.stage = 'draft';
      this.state.currentStage = 'draft';
    }
    this.state.status = 'running';
    await this.emit('gate/decided', { nodeId, decision, note: note ?? '' });
    await this.persist();
    await this.advance(nodeId, decision === 'approve');
    return this.drive();
  }

  private async finish(): Promise<SupervisorSnapshot> {
    this.state.status = 'completed';
    this.state.cursorNodeId = null;
    await this.emit('run/completed', {});
    await this.persist();
    return this.state;
  }

  private async advance(nodeId: string, ok: boolean): Promise<void> {
    const next = this.nextNodeId(nodeId, ok);
    if (next === EDGE_END) {
      this.state.cursorNodeId = null;
      await this.finish();
      return;
    }
    if (!ok) {
      this.state.currentIteration += 1;
      if (this.state.currentIteration > this.maxIterations) {
        this.state.status = 'failed';
        const node = this.state.nodes[nodeId];
        if (node) node.error = `maxIterations (${this.maxIterations}) exceeded`;
        await this.emit('run/failed', { reason: 'maxIterations' });
        await this.persist();
        return;
      }
    }
    const nextSpec = requireNode(this.graph, next);
    if (nextSpec.kind === 'execute') {
      this.state.nodes[next].iteration = this.state.currentIteration;
    }
    this.state.cursorNodeId = next;
  }

  private nextNodeId(nodeId: string, ok: boolean): string {
    const edges = this.graph.edges.filter((e) => e.from === nodeId);
    const match = edges.find((e) => {
      const when = e.when ?? 'always';
      if (when === 'always') return true;
      if (when === 'pass') return ok;
      if (when === 'fail') return !ok;
      return false;
    });
    return match ? match.to : EDGE_END;
  }

  private initialNodeId(): string | null {
    const startEdges = this.graph.edges.filter((e) => e.from === EDGE_START);
    if (startEdges.length > 0) return startEdges[0].to;
    const targeted = new Set(this.graph.edges.map((e) => e.to));
    const starts = this.graph.nodes
      .filter((n) => !targeted.has(n.id))
      .map((n) => n.id)
      .sort();
    return starts[0] ?? null;
  }

  private async promoteTo(stage: Stage, nodeId: string): Promise<void> {
    this.state.currentStage = stage;
    const record: VersionRecord = {
      stage,
      artifact: this.state.currentArtifact,
      nodeId,
      iteration: this.state.currentIteration,
      ts: Date.now(),
    };
    this.state.versions.push(record);
    await this.emit('version/promoted', { nodeId, stage, iteration: this.state.currentIteration });
  }

  private pickRollbackIndex(nodeId?: string): number {
    for (let i = this.checkpoints.length - 1; i >= 0; i--) {
      const snap = this.checkpoints[i].snapshot;
      const cursor = snap.cursorNodeId;
      if (!cursor) continue;
      const node = snap.nodes[cursor];
      if (!node || node.status !== 'pending') continue;
      if (!nodeId || cursor === nodeId) return i;
    }
    return -1;
  }

  // ---------------------------------------------------------------------------
  // Internals — persistence
  // ---------------------------------------------------------------------------

  private async emit(type: EventType, payload: Record<string, unknown>): Promise<void> {
    this.seq += 1;
    this.state.lastEventSeq = this.seq;
    const event: LoopEvent = { seq: this.seq, ts: Date.now(), type, payload };
    await this.store.appendEvents([event]);
  }

  private async persist(rollbackTarget: number | null = null): Promise<void> {
    this.state.updatedAt = Date.now();
    const snap = cloneSnapshot(this.state);
    await this.store.appendSnapshot({ ...snap, rollbackTarget });
    this.checkpoints.push({ snapshot: snap, ordinal: this.nextSnapshotOrdinal++ });
  }

  private assertStatus(expected: SupervisorSnapshot['status']): void {
    if (this.state.status !== expected) {
      throw new Error(`Expected supervisor status "${expected}", got "${this.state.status}".`);
    }
  }
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function makeInitialSnapshot(graph: GraphSpec, runId: string): SupervisorSnapshot {
  const nodes: Record<string, SupervisorSnapshot['nodes'][string]> = {};
  for (const n of graph.nodes) {
    nodes[n.id] = {
      id: n.id,
      kind: n.kind,
      status: 'pending',
      stage: 'draft',
      iteration: 1,
    };
  }
  return {
    runId,
    graphId: graph.id,
    graphName: graph.name,
    status: 'idle',
    currentStage: 'draft',
    currentIteration: 1,
    cursorNodeId: null,
    pauseRequested: false,
    nodes,
    versions: [],
    lastEventSeq: 0,
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function cloneSnapshot(s: SupervisorSnapshot): SupervisorSnapshot {
  return JSON.parse(JSON.stringify(s)) as SupervisorSnapshot;
}

function validateGraph(graph: GraphSpec): void {
  const ids = new Set<string>();
  for (const n of graph.nodes) {
    if (ids.has(n.id)) throw new Error(`validateGraph: duplicate node id "${n.id}".`);
    ids.add(n.id);
  }
  for (const e of graph.edges) {
    if (e.from !== EDGE_START && !ids.has(e.from)) {
      throw new Error(`validateGraph: edge from unknown node "${e.from}".`);
    }
    if (e.to !== EDGE_END && !ids.has(e.to)) {
      throw new Error(`validateGraph: edge to unknown node "${e.to}".`);
    }
    if (e.when !== undefined && e.when !== 'always' && e.when !== 'pass' && e.when !== 'fail') {
      throw new Error(`validateGraph: invalid edge.when "${String(e.when)}".`);
    }
  }
  // A run must have a reachable start: either a `start` edge or a source node.
  const hasStartEdge = graph.edges.some((e) => e.from === EDGE_START);
  const targeted = new Set(graph.edges.map((e) => e.to));
  const hasSourceNode = graph.nodes.some((n) => !targeted.has(n.id));
  if (!hasStartEdge && !hasSourceNode) {
    throw new Error('validateGraph: graph has no start node (no `start` edge and no source node).');
  }
}

function requireNode(graph: GraphSpec, id: string): NodeSpec {
  const node = graph.nodes.find((n) => n.id === id);
  if (!node) throw new Error(`Node "${id}" not found in graph "${graph.id}".`);
  return node;
}
