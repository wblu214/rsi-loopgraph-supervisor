/**
 * Persistence for the LoopGraph Supervisor.
 *
 * Two append-only, human-readable files under one directory:
 *
 *   <runId>.events.jsonl     — the audit log (every transition, in order).
 *   <runId>.snapshots.jsonl  — checkpoints (a full snapshot written at every
 *                              node boundary and control transition). The LAST
 *                              line is the authoritative current state; earlier
 *                              lines are rollback points.
 *
 * Why this split (documented in docs/DECISIONS.md):
 *   - The snapshots give O(1) crash recovery and precise rollback points.
 *   - The events log gives a greppable, append-only audit trail that is never
 *     rewritten, so "what happened" can always be reconstructed by a human or
 *     by tooling — the same philosophy DSH uses for session logs.
 *
 * JSONL is chosen over SQLite for the MVP because it is dependency-free,
 * transparent (`tail`/`cat`-able), and append-only by construction. The trade
 * is replay cost at scale, which snapshots already bound.
 */

import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LoopEvent, SupervisorSnapshot } from './types.js';

export interface Storage {
  appendEvents(events: LoopEvent[]): Promise<void>;
  readEvents(): Promise<LoopEvent[]>;
  appendSnapshot(snapshot: SupervisorSnapshot): Promise<void>;
  readSnapshots(): Promise<SupervisorSnapshot[]>;
  clear(): Promise<void>;
}

export class JsonlStore implements Storage {
  private readonly dir: string;
  private readonly runId: string;

  constructor(dir: string, runId: string) {
    this.dir = dir;
    this.runId = runId;
  }

  private get eventsPath(): string {
    return join(this.dir, `${this.runId}.events.jsonl`);
  }

  private get snapshotsPath(): string {
    return join(this.dir, `${this.runId}.snapshots.jsonl`);
  }

  async appendEvents(events: LoopEvent[]): Promise<void> {
    if (events.length === 0) return;
    await mkdir(this.dir, { recursive: true });
    const text = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
    await appendFile(this.eventsPath, text, 'utf8');
  }

  async readEvents(): Promise<LoopEvent[]> {
    const lines = await this.readLines(this.eventsPath);
    return lines.map((line) => JSON.parse(line) as LoopEvent);
  }

  async appendSnapshot(snapshot: SupervisorSnapshot): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await appendFile(this.snapshotsPath, JSON.stringify(snapshot) + '\n', 'utf8');
  }

  async readSnapshots(): Promise<SupervisorSnapshot[]> {
    const lines = (await this.readText(this.snapshotsPath)).split('\n');
    const snapshots: SupervisorSnapshot[] = [];
    for (const [index, value] of lines.entries()) {
      const line = value.trim();
      if (!line) continue;
      try {
        snapshots.push(JSON.parse(line) as SupervisorSnapshot);
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        const record = index === lines.length - 1 ? 'unterminated snapshot record' : 'snapshot record';
        throw new Error(`Invalid ${record} at line ${index + 1}; recovery stopped and no snapshot data was changed.`);
      }
    }
    return snapshots;
  }

  async clear(): Promise<void> {
    await rm(this.eventsPath, { force: true });
    await rm(this.snapshotsPath, { force: true });
  }

  private async readLines(path: string): Promise<string[]> {
    return (await this.readText(path)).split('\n').map((line) => line.trim()).filter(Boolean);
  }

  private async readText(path: string): Promise<string> {
    try {
      return await readFile(path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw err;
    }
  }
}

/** Helper for callers that need a full-projection write in one shot. */
export async function writeJsonAtomic(path: string, data: unknown): Promise<void> {
  const tmp = path + '.tmp';
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await rename(tmp, path);
}
