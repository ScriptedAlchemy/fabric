export type Timing = { file: string; ms: number; source?: string; cases?: { line: number; id: string; ms: number }[] };
export type Shard = { target: string; workers: number; args: string[] };

type Member = { name: string; cpus: number };

function splitCases(files: readonly string[], previous: readonly Timing[], count: number) {
  const timings = new Map(previous.map(timing => [timing.file, timing]));
  if (timings.size !== previous.length || timings.size !== files.length) return;

  let slowest: Timing | undefined;
  let nextMs = 0;
  for (const file of files) {
    const timing = timings.get(file);
    if (!timing || !Number.isFinite(timing.ms) || timing.ms < 0) return;
    if (!slowest || timing.ms > slowest.ms) {
      nextMs = slowest?.ms ?? 0;
      slowest = timing;
    } else {
      nextMs = Math.max(nextMs, timing.ms);
    }
  }
  if (!slowest?.cases || slowest.cases.length < count || slowest.ms < 1.5 * nextMs) return;

  const { file, cases } = slowest;
  if (file.startsWith("-") || /[^a-zA-Z0-9_./-]/.test(file)) return;
  const filter = file.toLocaleLowerCase();
  if (files.some(other => other !== file && other.toLocaleLowerCase().includes(filter))) return;

  const ids = new Set<string>();
  const lines = new Set<number>();
  let caseMs = 0;
  for (const { id, line, ms } of cases) {
    if (id.length !== 64 || !/^[a-f0-9]+$/.test(id) || ids.has(id) ||
      !Number.isSafeInteger(line) || line < 1 || lines.has(line) || !Number.isFinite(ms) || ms < 0) return;
    ids.add(id);
    lines.add(line);
    caseMs += ms;
  }
  if (!Number.isFinite(caseMs)) return;

  const groups = Array.from({ length: count }, () => ({ ms: 0, args: [] as string[] }));
  for (const [index, test] of [...cases].sort((a, b) => b.ms - a.ms || a.line - b.line).entries()) {
    const group = groups[index] ?? groups.reduce((lightest, candidate) => candidate.ms < lightest.ms ? candidate : lightest);
    group.ms += test.ms;
    group.args.push(`${file}:${test.line}`);
  }

  const setupMs = Math.max(0, slowest.ms - caseMs);
  const splitMs = setupMs + Math.max(...groups.map(group => group.ms));
  if (slowest.ms - splitMs < Math.max(1_000, slowest.ms / 4)) return;
  return { exclude: `--exclude=${file}`, groups };
}

export function planVitest(files: readonly string[], members: readonly Member[], previous: readonly Timing[]): Shard[] {
  if (files.length < 2 || members.length < 2 || new Set(files).size !== files.length ||
    files.some(file => file.includes("\0") || file.split("/").some(part => !part || part === "." || part === ".."))) return [];
  if (new Set(members.map(member => member.name)).size !== members.length ||
    members.some(({ name, cpus }) => !name || name.includes("\0") || !Number.isSafeInteger(cpus) || cpus < 1)) return [];

  const selected = members.slice(0, files.length);
  const split = files.length > members.length && members.every(member => member.cpus >= 2)
    ? splitCases(files, previous, members.length) : undefined;
  const shards = selected.map(({ name, cpus }, index) => ({
    target: name,
    workers: split ? cpus - 1 : cpus,
    args: [`--shard=${index + 1}/${selected.length}`, ...(split ? [split.exclude] : [])],
  }));
  if (split) {
    for (const [index, { name }] of selected.entries()) {
      shards.push({ target: name, workers: 1, args: split.groups[index]!.args });
    }
  }
  return shards;
}
