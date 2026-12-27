// One inference slot, foreground queries first. Unlike a promise-tail mutex,
// queued jobs remain cancellable and do not retain a disconnected HTTP request.
// Only automatic work is preempted; explicit index work yields between chunks.
// Reference/adaptation: docs/embedding-scheduling.md.
export function createEmbeddingQueue({ maxQueued = 64 } = {}) {
  const jobs = [];
  let active;
  let stopped = false;
  const rank = { query: 0, index: 1, background: 2 };

  function pump() {
    if (active || stopped) return;
    jobs.sort((a, b) => rank[a.priority] - rank[b.priority]);
    const job = jobs.shift();
    if (!job) return;
    active = job;
    job.pending = Promise.resolve().then(() => {
      job.controller.signal.throwIfAborted();
      return job.task(job.controller.signal);
    }).then(job.resolve, job.reject).finally(() => {
      job.signal?.removeEventListener("abort", job.abort);
      active = undefined;
      pump();
    });
  }

  return {
    get busy() { return active !== undefined || jobs.length > 0; },
    run(task, { priority = "query", signal } = {}) {
      if (stopped) return Promise.reject(new Error("embedding queue is stopped"));
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (jobs.length >= maxQueued) return Promise.reject(new Error("embedding queue is full"));
      if (!Object.hasOwn(rank, priority)) priority = "query";
      return new Promise((resolve, reject) => {
        const controller = new AbortController();
        const job = { task, priority, signal, controller, resolve, reject };
        job.abort = () => {
          controller.abort(signal?.reason);
          const index = jobs.indexOf(job);
          if (index >= 0) {
            jobs.splice(index, 1);
            signal?.removeEventListener("abort", job.abort);
            reject(controller.signal.reason);
          }
        };
        signal?.addEventListener("abort", job.abort, { once: true });
        jobs.push(job);
        if (priority === "query" && active?.priority === "background") {
          active.controller.abort(new Error("automatic embedding yielded to a foreground query"));
        }
        pump();
      });
    },
    async dispose() {
      stopped = true;
      for (const job of jobs.splice(0)) {
        job.signal?.removeEventListener("abort", job.abort);
        job.controller.abort();
        job.reject(job.controller.signal.reason);
      }
      active?.controller.abort();
      await active?.pending;
    },
  };
}
