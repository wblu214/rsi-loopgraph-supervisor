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

import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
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
    const text = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
    await this.appendLines(this.eventsPath, text);
  }

  async readEvents(): Promise<LoopEvent[]> {
    const lines = await this.readLines(this.eventsPath);
    return lines.map((line) => JSON.parse(line) as LoopEvent);
  }

  async appendSnapshot(snapshot: SupervisorSnapshot): Promise<void> {
    await this.appendLines(this.snapshotsPath, JSON.stringify(snapshot) + '\n');
  }

  async readSnapshots(): Promise<SupervisorSnapshot[]> {
    const lines = await this.readLines(this.snapshotsPath);
    return lines.map((line) => JSON.parse(line) as SupervisorSnapshot);
  }

  async clear(): Promise<void> {
    await rm(this.eventsPath, { force: true });
    await rm(this.snapshotsPath, { force: true });
  }

  private async appendLines(path: string, text: string): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const file = await open(path, 'a+');
    try {
      const { size } = await file.stat();
      let separator = '';
      if (size > 0) {
        const end = Buffer.alloc(1);
        const { bytesRead } = await file.read(end, 0, 1, size - 1);
        if (bytesRead !== 1) throw new Error('JSONL file changed during append');
        if (end[0] !== 0x0a) {
          // The normal newline-terminated path never rescans the log.
          const existing = await file.readFile('utf8');
          const tail = existing.slice(existing.lastIndexOf('\n') + 1);
          try {
            JSON.parse(tail);
          } catch (cause) {
            throw new Error('Incomplete JSONL tail; existing data left intact', { cause });
          }
          separator = '\n';
        }
      }
      await file.appendFile(separator + text, 'utf8');
    } finally {
      await file.close();
    }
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
