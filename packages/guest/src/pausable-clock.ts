interface Timeout {
  readonly run: () => void;
  leftMs: number;
  startedAt: number;
  timer?: NodeJS.Timeout;
}

/** Timeouts that stand still together while the host holds a guest. */
export function pausableClock() {
  const timeouts = new Set<Timeout>();
  let paused = false;
  function start(timeout: Timeout) {
    timeout.startedAt = performance.now();
    timeout.timer = setTimeout(() => {
      timeouts.delete(timeout);
      timeout.run();
    }, timeout.leftMs);
  }
  return {
    /** Runs `run` after `ms` unpaused milliseconds, unless the returned function is called first. */
    timeout(run: () => void, ms: number) {
      const timeout: Timeout = { run, leftMs: ms, startedAt: 0 };
      timeouts.add(timeout);
      if (!paused) start(timeout);
      return () => {
        clearTimeout(timeout.timer);
        timeouts.delete(timeout);
      };
    },
    pause() {
      if (paused) return;
      paused = true;
      for (const timeout of timeouts) {
        clearTimeout(timeout.timer);
        timeout.leftMs = Math.max(0, timeout.leftMs - (performance.now() - timeout.startedAt));
      }
    },
    resume() {
      if (!paused) return;
      paused = false;
      for (const timeout of timeouts) start(timeout);
    },
  };
}

export type PausableClock = ReturnType<typeof pausableClock>;
