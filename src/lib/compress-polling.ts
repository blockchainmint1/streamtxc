/** Progress requests are observations, not evidence that a conversion failed. */
export function pollCompression<T extends { status: string }>(options: {
  check: () => Promise<T | null>;
  onStatus: (status: T) => void;
  onUnavailable: () => void;
  intervalMs: number;
  schedule?: (tick: () => void, delay: number) => () => void;
}): () => void {
  const schedule = options.schedule ?? ((tick, delay) => {
    const timer = setTimeout(tick, delay);
    return () => clearTimeout(timer);
  });
  let stopped = false;
  let cancelTimer: (() => void) | undefined;
  const tick = async () => {
    try {
      const status = await options.check();
      if (stopped) return;
      if (status) {
        options.onStatus(status);
        if (status.status === "done" || status.status === "failed") stopped = true;
      } else {
        options.onUnavailable();
      }
    } catch {
      if (!stopped) options.onUnavailable();
    }
    // Schedule only after this request finishes, preventing overlapping replies.
    if (!stopped) cancelTimer = schedule(() => { void tick(); }, options.intervalMs);
  };
  void tick();
  return () => {
    stopped = true;
    cancelTimer?.();
  };
}