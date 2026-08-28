/**
 * Deterministic in-process harness adapter — used by the demo and the tests so
 * the whole LoopGraph lifecycle can be exercised WITHOUT an LLM or credentials.
 *
 * It simulates an RSI loop: each `execute` iteration produces a slightly better
 * artifact (a real JSON object with a `quality` score), and each `verify`
 * measures that quality against a pass threshold. The result is fully
 * reproducible, which makes the supervisor's control-plane behaviour (pause /
 * resume / rollback / HITL / promotion) testable in isolation.
 */

import type { HarnessAdapter } from '../../core/harness.js';
import type { HarnessResult, WorkUnit } from '../../core/types.js';

export interface MockHarnessOptions {
  /** Verify passes when artifact quality >= threshold. Default 0.8. */
  threshold?: number;
  /** Quality added per RSI iteration. Default 0.5. */
  qualityStep?: number;
  /** Simulated work latency in milliseconds. Default 0. */
  latencyMs?: number;
}

export class MockHarness implements HarnessAdapter {
  readonly name = 'mock';

  private readonly threshold: number;
  private readonly qualityStep: number;
  private readonly latencyMs: number;

  constructor(opts: MockHarnessOptions = {}) {
    this.threshold = opts.threshold ?? 0.8;
    this.qualityStep = opts.qualityStep ?? 0.5;
    this.latencyMs = opts.latencyMs ?? 0;
  }

  async run(unit: WorkUnit): Promise<HarnessResult> {
    if (this.latencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
    }

    if (unit.kind === 'execute') {
      return { execute: this.execute(unit) };
    }
    return { verify: this.verify(unit) };
  }

  private execute(unit: WorkUnit): NonNullable<HarnessResult['execute']> {
    const quality = Number((unit.iteration * this.qualityStep).toFixed(3));
    const artifact = {
      revision: unit.iteration,
      code: `function solve_v${unit.iteration}() { /* simulated revision ${unit.iteration} */ }`,
      quality,
    };
    return {
      ok: true,
      artifact,
      note: `produced revision ${unit.iteration} (quality ${quality})`,
    };
  }

  private verify(unit: WorkUnit): NonNullable<HarnessResult['verify']> {
    const quality = readQuality(unit.artifact);
    const ok = quality >= this.threshold;
    return {
      ok,
      score: quality,
      reason: ok
        ? `quality ${quality} >= threshold ${this.threshold}`
        : `quality ${quality} < threshold ${this.threshold}`,
    };
  }
}

function readQuality(artifact: unknown): number {
  if (artifact && typeof artifact === 'object' && 'quality' in artifact) {
    const q = (artifact as { quality: unknown }).quality;
    if (typeof q === 'number') return q;
  }
  return 0;
}
