/**
 * The harness seam (扩展点) — the ONLY thing the LoopGraph core knows about the
 * outside world.
 *
 * "Harness-neutral" means: the core engine never imports DeepSeek Harness,
 * Claude Code, Codex, LangGraph, etc. It only imports this interface. To run on
 * a different harness you implement `HarnessAdapter` once and pass it in; the
 * entire graph/supervision layer stays untouched.
 *
 * Concretely, an adapter is responsible for turning one `WorkUnit` (an
 * `execute` or `verify` step) into an agent invocation and returning a
 * `HarnessResult`. The core decides *what* to run and *when*; the adapter
 * decides *how* to run it.
 */

import type { HarnessResult, WorkUnit } from './types.js';

export interface HarnessAdapter {
  /** Stable, human-readable adapter name (for logs). */
  readonly name: string;

  /**
   * Execute one work unit. The result shape depends on `unit.kind`:
   *   - `execute` → must return `execute`
   *   - `verify`  → must return `verify`
   *
   * Throwing is treated by the engine as a node failure.
   */
  run(unit: WorkUnit): Promise<HarnessResult>;
}
