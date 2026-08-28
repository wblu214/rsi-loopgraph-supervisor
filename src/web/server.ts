/**
 * Web dashboard server — observe and control a live LoopGraph run over HTTP.
 *
 * Zero runtime dependencies: it uses Node's built-in `http` server and serves a
 * single static HTML page (vanilla JS + inline SVG). The supervisor runs in this
 * process with the deterministic mock harness, so the dashboard works offline
 * and without any API key.
 *
 * Run with:  npm run web   (then open http://127.0.0.1:3210)
 *
 * Endpoints:
 *   GET  /api/graph    → the GraphSpec (for rendering)
 *   GET  /api/state    → current SupervisorSnapshot
 *   GET  /api/events   → append-only audit log
 *   POST /api/control  → { action, nodeId?, note? }
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { JsonlStore, LoopGraphSupervisor } from '../core/index.js';
import { MockHarness } from '../adapters/mock/mockHarness.js';
import { mockOptions, rsiGraph } from '../demo/graph.js';
import type { LoopEvent, SupervisorSnapshot } from '../core/types.js';

const PORT = Number(process.env.PORT ?? 3210);
const STORAGE_DIR = join(process.cwd(), '.demo-data');
const here = dirname(fileURLToPath(import.meta.url));

let supervisor: LoopGraphSupervisor | null = null;
// Serialize control actions so concurrent clicks can't interleave state changes.
let chain: Promise<unknown> = Promise.resolve();

async function resetSupervisor(): Promise<LoopGraphSupervisor> {
  const store = new JsonlStore(STORAGE_DIR, rsiGraph.id);
  supervisor = await LoopGraphSupervisor.create({
    graph: rsiGraph,
    harness: new MockHarness(mockOptions),
    store,
    maxIterations: 5,
  });
  return supervisor;
}

async function loadOrReset(): Promise<LoopGraphSupervisor> {
  if (supervisor) return supervisor;
  // Try to recover a persisted run first; otherwise create a fresh one.
  try {
    supervisor = await LoopGraphSupervisor.load({
      graph: rsiGraph,
      harness: new MockHarness(mockOptions),
      store: new JsonlStore(STORAGE_DIR, rsiGraph.id),
      maxIterations: 5,
    });
  } catch {
    supervisor = null;
  }
  return supervisor ?? (await resetSupervisor());
}

type ControlAction =
  | 'start'
  | 'pause'
  | 'resume'
  | 'approve'
  | 'reject'
  | 'rollback'
  | 'reset';

async function applyControl(action: ControlAction, nodeId?: string, note?: string): Promise<SupervisorSnapshot> {
  if (action === 'reset') {
    const sup = await resetSupervisor();
    return sup.snapshot;
  }
  const sup = await loadOrReset();
  switch (action) {
    case 'start': return sup.start();
    case 'pause': return sup.pause();
    case 'resume': return sup.resume();
    case 'approve': return sup.approve(note);
    case 'reject': return sup.reject(note);
    case 'rollback': return sup.rollback(nodeId);
    default: throw new Error(`unsupported action "${action}"`);
  }
}

function sendJson(res: import('node:http').ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(text);
}

function readBody(req: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const path = url.pathname;

  try {
    if (path === '/' || path === '/index.html') {
      const html = await readFile(join(here, 'index.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (path === '/api/graph' && req.method === 'GET') {
      sendJson(res, 200, rsiGraph);
      return;
    }
    if (path === '/api/state' && req.method === 'GET') {
      const sup = await loadOrReset();
      sendJson(res, 200, { snapshot: sup.snapshot });
      return;
    }
    if (path === '/api/events' && req.method === 'GET') {
      const sup = await loadOrReset();
      const events: LoopEvent[] = await sup.audit();
      sendJson(res, 200, { events });
      return;
    }
    if (path === '/api/control' && req.method === 'POST') {
      const body = await readBody(req);
      const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
      const action = String(parsed.action) as ControlAction;
      const nodeId = typeof parsed.nodeId === 'string' ? parsed.nodeId : undefined;
      const note = typeof parsed.note === 'string' ? parsed.note : undefined;
      chain = chain
        .then(async () => {
          const snapshot = await applyControl(action, nodeId, note);
          return snapshot;
        })
        .catch((err) => {
          throw err;
        });
      try {
        const snapshot = await chain;
        sendJson(res, 200, { ok: true, snapshot });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, () => {
  console.log(`LoopGraph Supervisor dashboard → http://127.0.0.1:${PORT}`);
  console.log(`persistence dir: ${STORAGE_DIR}`);
});
