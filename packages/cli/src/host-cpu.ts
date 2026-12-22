import { cpus } from "node:os";

function counters() {
  let busy = 0, idle = 0;
  for (const { times } of cpus()) {
    busy += times.user + times.nice + times.sys + times.irq;
    idle += times.idle;
  }
  return { busy, idle };
}

export function hostCpuSampler(read = counters, now = () => performance.now()) {
  let previous = read();
  let sampled = now();
  let percent: number | undefined;
  return () => {
    const time = now();
    if (time - sampled < 1000) return percent;
    const current = read();
    const busy = current.busy - previous.busy;
    const idle = current.idle - previous.idle;
    previous = current;
    sampled = time;
    percent = busy >= 0 && idle >= 0 && busy + idle > 0 ? Math.round(100 * busy / (busy + idle)) : undefined;
    return percent;
  };
}

const idleWindow = 10;

/**
 * Whole cores of this provider that stayed idle through the last ten one-second readings, or none until there are ten.
 * A CPU quota can give it fewer cores than the host has. The readings cover the whole host and cannot tell whose
 * work it runs, so every busy core counts against the provider's own.
 */
export function idleCores(cores: number, hostCores = cpus().length) {
  const readings: number[] = [];
  return {
    record(percent: number | undefined) {
      if (percent === undefined) readings.length = 0;
      else if (readings.push(percent) > idleWindow) readings.shift();
    },
    idle: () => readings.length < idleWindow ? 0 : Math.max(0, Math.floor(cores - hostCores * Math.max(...readings) / 100)),
  };
}
