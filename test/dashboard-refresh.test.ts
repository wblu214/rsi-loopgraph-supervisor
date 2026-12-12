import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function dashboard() {
  const html = await readFile(new URL('../src/web/index.html', import.meta.url), 'utf8');
  const source = html.slice(html.indexOf('let graph = null;'), html.indexOf('function rankOf'));
  const olderEvents = deferred<unknown>();
  const started = deferred<void>();
  const header = { textContent: '' };
  const rendered: string[] = [];
  let stateReads = 0;
  let eventReads = 0;
  const fetch = async (url: string) => {
    if (url === '/api/graph') return { json: async () => ({}) };
    if (url === '/api/state') {
      const status = stateReads++ === 0 ? 'awaiting_hitl' : 'completed';
      return { json: async () => ({ snapshot: { status } }) };
    }
    assert.equal(url, '/api/events');
    if (eventReads++ === 0) {
      started.resolve();
      return { json: () => olderEvents.promise };
    }
    return { json: async () => ({ events: [] }) };
  };
  const sandbox = {
    fetch, document: { getElementById: () => header },
    renderGraph() {}, renderVersions() {}, renderEvents() {},
    record: (status: string) => rendered.push(status),
  };
  const refresh = runInNewContext(source + '\nfunction renderStatus() { record(state.status); }\nrefresh', sandbox) as () => Promise<void>;
  return { refresh, olderEvents, started, header, rendered };
}

test('a delayed poll does not replace a newer completed run with an older pending view', async () => {
  const { refresh, olderEvents, started, rendered } = await dashboard();
  const old = refresh();
  await started.promise;
  await refresh();
  olderEvents.resolve({ events: [] });
  await old;
  assert.deepEqual(rendered, ['completed']);
});

test('a delayed failed poll does not show a disconnect after a newer poll succeeds', async () => {
  const { refresh, olderEvents, started, header, rendered } = await dashboard();
  const old = refresh();
  await started.promise;
  await refresh();
  olderEvents.reject(new Error('network timeout'));
  await old;
  assert.deepEqual(rendered, ['completed']);
  assert.equal(header.textContent, '');
});
