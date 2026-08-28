/**
 * DSH-first harness adapter (DeepSeek Harness integration).
 *
 * This implements the SAME `HarnessAdapter` seam that the mock adapter does,
 * but backs it with DeepSeek Harness's subagent runtime. Each LoopGraph
 * `execute` / `verify` node is delegated to a one-shot subagent via
 * `ctx.subagents.start(...)`; the subagent's final assistant output is parsed
 * back into the `HarnessResult` shape the core engine expects.
 *
 * The adapter depends only on the small STRUCTURAL interfaces below, not on the
 * `@deepseek-ai/*` packages. Inside a live DSH host, `ctx.subagents` satisfies
 * `DshSubagentHost` directly (see `plugin.ts` for the wiring). This is exactly
 * the "harness-neutral" property: the core knows nothing about DSH, and the DSH
 * adapter knows nothing about the LoopGraph core beyond `HarnessAdapter`.
 */

import type { HarnessAdapter } from '../../core/harness.js';
import type { HarnessResult, WorkUnit } from '../../core/types.js';

/** Minimal structural view of DSH's `ctx.subagents.start` request. */
export interface DshSubagentRequest {
  prompt: string;
  label?: string;
  /** The delegating parent agent (DSH requires an exact online parent). */
  parent: unknown;
  signal?: unknown;
  /** Optional structured-output schema (provider must support `outputSchema`). */
  outputSchema?: unknown;
}

/** Minimal structural view of DSH's `SubagentRun`. */
export interface DshSubagentRun {
  result: Promise<{
    /** Final assistant text (`finalAssistantOutput` in DSH). */
    output: unknown;
    structured?: unknown;
    stopReason: string;
  }>;
  dispose(): Promise<void>;
}

/** The one capability the adapter needs from a DSH host. */
export interface DshSubagentHost {
  start(provider: string, request: DshSubagentRequest): Promise<DshSubagentRun>;
}

export interface DshHarnessOptions {
  host: DshSubagentHost;
  /** Subagent provider name; default `in-process`. */
  provider?: string;
  /** The delegating parent agent (required by DSH's subagent seam). */
  parent: unknown;
  /** Optional JSON output schema for the delegated subagent. */
  outputSchema?: unknown;
}

export class DshHarnessAdapter implements HarnessAdapter {
  readonly name = 'dsh';

  private readonly host: DshSubagentHost;
  private readonly provider: string;
  private readonly parent: unknown;
  private readonly outputSchema: unknown;

  constructor(opts: DshHarnessOptions) {
    this.host = opts.host;
    this.provider = opts.provider ?? 'in-process';
    this.parent = opts.parent;
    this.outputSchema = opts.outputSchema;
  }

  async run(unit: WorkUnit): Promise<HarnessResult> {
    const prompt = buildPrompt(unit);
    const run = await this.host.start(this.provider, {
      prompt,
      label: `loopgraph:${unit.kind}:${unit.nodeId}`,
      parent: this.parent,
      outputSchema: this.outputSchema,
    });
    try {
      const result = await run.result;
      if (result.stopReason !== 'completed') {
        throw new Error(`subagent stopReason "${result.stopReason}"`);
      }
      // Prefer structured output when the provider produced it; otherwise parse text.
      const raw = result.structured ?? result.output;
      const parsed = parseJsonObject(raw);
      if (unit.kind === 'execute') {
        if (parsed && 'artifact' in parsed) {
          return { execute: { ok: true, artifact: parsed.artifact, note: noteOf(parsed) } };
        }
        // Fallback: treat the raw text itself as the artifact.
        return { execute: { ok: true, artifact: raw } };
      }
      // verify
      if (parsed && 'ok' in parsed) {
        return {
          verify: {
            ok: parsed.ok === true,
            score: typeof parsed.score === 'number' ? parsed.score : undefined,
            reason: typeof parsed.reason === 'string' ? parsed.reason : undefined,
          },
        };
      }
      throw new Error('subagent did not return a parseable verify result');
    } finally {
      await run.dispose();
    }
  }
}

function buildPrompt(unit: WorkUnit): string {
  const header = `You are one node in a supervised LoopGraph (RSI run "${unit.runId}", iteration ${unit.iteration}, stage "${unit.stage}").`;
  if (unit.kind === 'execute') {
    return [
      header,
      `Task (execute): ${unit.task || 'produce an artifact'}`,
      `Previous artifact (improve on it): ${JSON.stringify(unit.artifact ?? null)}`,
      'Return ONLY a JSON object of the form {"artifact": <your work product>}.',
    ].join('\n');
  }
  return [
    header,
    `Task (verify): ${unit.task || 'evaluate the artifact against the goal'}`,
    `Artifact to evaluate: ${JSON.stringify(unit.artifact ?? null)}`,
    'Return ONLY a JSON object of the form {"ok": true|false, "score": <number>, "reason": "<why>"}.',
  ].join('\n');
}

function parseJsonObject(raw: unknown): Record<string, unknown> | undefined {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    // Strip markdown code fences if present.
    const cleaned = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try {
      const parsed = JSON.parse(cleaned);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch {
      // fall through
    }
  }
  return undefined;
}

function noteOf(parsed: Record<string, unknown>): string | undefined {
  return typeof parsed.note === 'string' ? parsed.note : undefined;
}
