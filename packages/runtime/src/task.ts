export type StopReason = "TASK_TIMEOUT" | "TASK_CANCELLED";

export function createTask(timeoutMs: number) {
  const controller = new AbortController();
  const { signal } = controller;
  const deadline = performance.now() + timeoutMs;

  const timer = setTimeout(
    () => stop("TASK_TIMEOUT"),
    timeoutMs,
  ).unref();

  let pending = 0;
  let reason: StopReason | undefined;

  function stop(cause: StopReason) {
    if (reason) return;

    reason = cause;
    clearTimeout(timer);
    controller.abort(cause);
  }

  function stopReason() {
    if (performance.now() >= deadline) {
      stop("TASK_TIMEOUT");
    }

    return reason;
  }

  async function wait<T>(
    start: (signal: AbortSignal) => Promise<T>,
    awaitCleanup = false,
  ): Promise<T> {
    const stopped = stopReason();

    if (stopped) throw stopped;

    pending++;
    timer.ref();

    let onAbort: (() => void) | undefined;

    try {
      return await new Promise<T>((resolve, reject) => {
        if (!awaitCleanup) {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
        }

        start(signal).then(value => {
          const interrupted = stopReason();
          if (interrupted) reject(interrupted);
          else resolve(value);
        }, reject);
      });
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }

      if (--pending === 0) {
        timer.unref();
      }
    }
  }

  return {
    stopReason,
    wait,
    cancel() {
      if (!stopReason()) stop("TASK_CANCELLED");
    },
  };
}
