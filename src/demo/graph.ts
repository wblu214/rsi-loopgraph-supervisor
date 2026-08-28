/**
 * Shared canonical RSI demo graph — used by both the CLI demo (`run.ts`) and
 * the web dashboard (`web/server.ts`) so they exercise the exact same loop.
 */

import type { GraphSpec } from '../core/types.js';

export const rsiGraph: GraphSpec = {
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

export const mockOptions = { threshold: 0.8, qualityStep: 0.5 };
