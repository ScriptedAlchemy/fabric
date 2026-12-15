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
