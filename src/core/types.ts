/**
 * LoopGraph Supervisor — core domain types.
 *
 * These types are harness-neutral: they describe a graph of "loops" (execute →
 * verify → iterate → promote) without importing anything from DeepSeek Harness
 * (DSH). The engine in `engine.ts` and the persistence in `store.ts` only depend
 * on these types and on the `HarnessAdapter` seam in `harness.ts`.
 */

/** Version-promotion stages (版本晋级): draft → verified → released. */
export type Stage = 'draft' | 'verified' | 'released';

export const STAGES: readonly Stage[] = ['draft', 'verified', 'released'];

/** Returns the next stage, or undefined if already at the top. */
export function nextStage(stage: Stage): Stage | undefined {
  const i = STAGES.indexOf(stage);
  return i >= 0 && i < STAGES.length - 1 ? STAGES[i + 1] : undefined;
}

/** The four node kinds understood by the supervisor. */
export type NodeKind = 'execute' | 'verify' | 'gate' | 'promote';

/** Static declaration of one node in the LoopGraph. */
export interface NodeSpec {
  id: string;
  kind: NodeKind;
  /** Human-readable label for logs / UI. */
  label?: string;
  /** For `gate` nodes: the question the human is asked to decide. */
  prompt?: string;
  /** For `promote` nodes: explicit target stage (defaults to nextStage). */
  targetStage?: Stage;
  /** For `execute` / `verify` nodes: the work instruction handed to the agent. */
  task?: string;
}

/** A directed edge. `when` decides which outcome it matches. */
export interface EdgeSpec {
  from: string;
  to: string; // a node id, or the sentinels `start` / `end`
  when?: 'pass' | 'fail' | 'always';
}

export const EDGE_START = 'start';
export const EDGE_END = 'end';

export interface GraphSpec {
  id: string;
  name?: string;
  nodes: NodeSpec[];
  edges: EdgeSpec[];
}

/** One unit of work handed to the harness adapter (a single agent invocation). */
export interface WorkUnit {
  runId: string;
  nodeId: string;
  kind: NodeKind;
  /** Natural-language task. */
  task: string;
  /** Current version stage of the artifact being worked on. */
  stage: Stage;
  /** RSI loop iteration (1-based). */
  iteration: number;
  /** The artifact produced so far (carried across iterations). */
  artifact?: unknown;
}

export interface ExecuteResult {
  ok: boolean;
  /** The produced artifact (must be JSON-serializable). */
  artifact: unknown;
  note?: string;
}

export interface VerifyResult {
  ok: boolean;
  /** Optional numeric score for observability. */
  score?: number;
  reason?: string;
}

/** What the harness returns for one work unit. */
export interface HarnessResult {
  execute?: ExecuteResult;
  verify?: VerifyResult;
}

export type NodeStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'awaiting_hitl';

/** One entry in the version-promotion history (版本晋级日志). */
export interface VersionRecord {
  stage: Stage;
  artifact: unknown;
  nodeId: string;
  iteration: number;
  ts: number;
}

/** Runtime state of one node. */
export interface NodeState {
  id: string;
  kind: NodeKind;
  status: NodeStatus;
  stage: Stage;
  iteration: number;
  artifact?: unknown;
  score?: number;
  note?: string;
  error?: string;
  decision?: 'approve' | 'reject';
  decisionNote?: string;
}

export type RunStatus =
  | 'idle'
  | 'running'
  | 'paused'
  | 'awaiting_hitl'
  | 'completed'
  | 'failed'
  | 'rolled_back';

/**
 * The full, JSON-serializable projection of the supervisor. This is what gets
 * persisted as a snapshot and what every command returns for observability.
 */
export interface SupervisorSnapshot {
  runId: string;
  graphId: string;
  graphName?: string;
  status: RunStatus;
  currentStage: Stage;
  /** The artifact carried forward across RSI iterations. */
  currentArtifact?: unknown;
  currentIteration: number;
  /** The node about to run, or null when idle/between transitions. */
  cursorNodeId: string | null;
  pauseRequested: boolean;
  nodes: Record<string, NodeState>;
  versions: VersionRecord[];
  lastEventSeq: number;
  startedAt: number;
  updatedAt: number;
}

/** Event types written to the append-only audit log. */
export type EventType =
  | 'run/created'
  | 'run/started'
  | 'node/started'
  | 'node/completed'
  | 'node/failed'
  | 'checkpoint'
  | 'gate/requested'
  | 'gate/decided'
  | 'version/promoted'
  | 'paused'
  | 'resumed'
  | 'rolled_back'
  | 'run/completed'
  | 'run/failed';

/** One append-only audit-log entry. `seq` is monotonic and unique per run. */
export interface LoopEvent {
  seq: number;
  ts: number;
  type: EventType;
  payload: Record<string, unknown>;
}
