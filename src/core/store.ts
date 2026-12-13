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

import { appendFile, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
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
    const lines = await this.readLines(this.snapshotsPath);
    return lines.map((line) => JSON.parse(line) as SupervisorSnapshot);
  }

  /** An empty file is still persisted state, not permission to start over. */
  async hasPersistedFiles(): Promise<boolean> {
    for (const path of [this.snapshotsPath, this.eventsPath]) {
      try {
        await lstat(path);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    return false;
  }

  async clear(): Promise<void> {
    await rm(this.eventsPath, { force: true });
    await rm(this.snapshotsPath, { force: true });
  }

  private async readLines(path: string): Promise<string[]> {
    try {
      const text = await readFile(path, 'utf8');
      return text
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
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
