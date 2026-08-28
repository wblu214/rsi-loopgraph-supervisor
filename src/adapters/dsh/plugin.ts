/**
 * DeepSeek Harness plugin — the "DSH-first" mount point.
 *
 * This file is compiled INSIDE a DeepSeek Harness checkout (its `@deepseek-ai/*`
 * imports are peer dependencies there). It is excluded from this repo's main
 * `tsc` build (see tsconfig.json) so the core stays installable and runnable
 * with zero DSH dependencies; the deterministic demo and tests use the mock
 * adapter instead.
 *
 * What it does when loaded by DSH:
 *   - Registers a `ctx.loopgraph` service (a small in-process registry of
 *     supervisors backed by `JsonlStore` + `DshHarnessAdapter`).
 *   - Registers a model-facing `loopgraph` tool so an agent running inside DSH
 *     can create / observe / pause / resume / roll back / approve a LoopGraph.
 *
 * The engine, store, and harness seam are all imported from the harness-neutral
 * core; only this file touches DSH's plugin/tool APIs.
 */

import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { JsonlStore } from '../../core/store.js';
import { LoopGraphSupervisor } from '../../core/engine.js';
import { DshHarnessAdapter, type DshSubagentHost } from './dshHarness.js';
import type { GraphSpec, SupervisorSnapshot } from '../../core/types.js';

export const name = '@deepseek-ai/dsh-loopgraph';

export const Config = z.object({
  storageDir: z.string().description('Directory for LoopGraph JSONL persistence').default('.dsh-loopgraph'),
  subagentProvider: z.string().description('Subagent provider name').default('in-process'),
  maxIterations: z.number().description('RSI loop iteration cap').default(100),
});

interface LoopGraphContext {
  subagents: DshSubagentHost;
  agents: { requireInitiator(): unknown };
  loopgraph?: LoopGraphManager;
}

export class LoopGraphManager {
  private readonly runs = new Map<string, LoopGraphSupervisor>();

  constructor(
    private readonly ctx: LoopGraphContext,
    private readonly config: { storageDir: string; subagentProvider: string; maxIterations: number },
  ) {}

  private harness(): DshHarnessAdapter {
    return new DshHarnessAdapter({
      host: this.ctx.subagents,
      provider: this.config.subagentProvider,
      parent: this.ctx.agents.requireInitiator(),
    });
  }

  async create(graph: GraphSpec): Promise<SupervisorSnapshot> {
    const store = new JsonlStore(this.config.storageDir, graph.id);
    const sup = await LoopGraphSupervisor.create({
      graph,
      harness: this.harness(),
      store,
      maxIterations: this.config.maxIterations,
    });
    this.runs.set(sup.snapshot.runId, sup);
    return sup.snapshot;
  }

  async load(graph: GraphSpec): Promise<SupervisorSnapshot> {
    const store = new JsonlStore(this.config.storageDir, graph.id);
    const sup = await LoopGraphSupervisor.load({
      graph,
      harness: this.harness(),
      store,
      maxIterations: this.config.maxIterations,
    });
    this.runs.set(sup.snapshot.runId, sup);
    return sup.snapshot;
  }

  get(runId: string): LoopGraphSupervisor | undefined {
    return this.runs.get(runId);
  }
}

export function apply(ctx: LoopGraphContext, config: { storageDir: string; subagentProvider: string; maxIterations: number }) {
  const manager = new LoopGraphManager(ctx, config);
  ctx.loopgraph = manager;

  // Model-facing tool: one `action` per control-plane verb.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (defineTool as any)({
    name: 'loopgraph',
    description:
      'Create, observe, and control a LoopGraph Supervisor run (execute/verify/loop/HITL/promote). ' +
      'Actions: create, load, start, pause, resume, approve, reject, rollback, observe, audit.',
    input: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'load', 'start', 'pause', 'resume', 'approve', 'reject', 'rollback', 'observe', 'audit'],
          description: 'Which control-plane operation to perform.',
        },
        graph: { type: 'object', description: 'GraphSpec for create/load.' },
        run_id: { type: 'string', description: 'runId for observe/control actions.' },
        node_id: { type: 'string', description: 'Target node id for rollback.' },
        note: { type: 'string', description: 'Human note for approve/reject.' },
      },
      required: ['action'],
    },
    output: { type: 'object', additionalProperties: true },
    async execute(args: Record<string, unknown>) {
      const action = String(args.action);
      const graph = args.graph as GraphSpec | undefined;
      const runId = args.run_id as string | undefined;

      if (action === 'create' && graph) return manager.create(graph);
      if (action === 'load' && graph) return manager.load(graph);
      if (!runId) throw new Error('run_id is required for this action');
      const sup = manager.get(runId);
      if (!sup) throw new Error(`unknown run_id "${runId}"`);

      switch (action) {
        case 'start': return sup.start();
        case 'pause': return sup.pause();
        case 'resume': return sup.resume();
        case 'approve': return sup.approve(args.note as string | undefined);
        case 'reject': return sup.reject(args.note as string | undefined);
        case 'rollback': return sup.rollback(args.node_id as string | undefined);
        case 'observe': return sup.snapshot;
        case 'audit': return sup.audit();
        default: throw new Error(`unsupported action "${action}"`);
      }
    },
  });
}
