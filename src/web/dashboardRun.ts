import { LoopGraphSupervisor } from '../core/engine.js';
import type { SupervisorOptions } from '../core/engine.js';
import type { JsonlStore } from '../core/store.js';

export function dashboardRun(opts: SupervisorOptions & { store: JsonlStore }) {
  let current: Promise<LoopGraphSupervisor> | undefined;

  function track(next: Promise<LoopGraphSupervisor>) {
    current = next;
    void next.catch(() => {
      if (current === next) current = undefined;
    });
    return next;
  }

  return {
    get: () => current ?? track(LoopGraphSupervisor.open(opts)),
    // A deliberate reset waits for an in-flight startup and may recover from
    // its failure. A read never calls create() or clears persisted state.
    reset: () => track((current ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => LoopGraphSupervisor.create(opts))),
  };
}
