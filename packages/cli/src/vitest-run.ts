import { randomUUID } from "node:crypto";
import type { Span, SpanCommand, SpanRunIo } from "@fabric/client/span";
import { decodeJsonText } from "@fabric/contract";
import type { SpanStatus } from "@fabric/contract/span";
import { maxBytes, readReports, vitestDiscovery, vitestLaunch } from "./vitest-guest.ts";
import { planVitest } from "./vitest-plan.ts";
import type { Timing } from "./vitest-plan.ts";
import { verifyVitest } from "./vitest-report.ts";

export interface VitestRun {
  previous: readonly Timing[];
  verified(result: ReturnType<typeof verifyVitest>): void;
}

const maxArgumentBytes = 128 * 1024;

export async function runVitest(span: Span, command: SpanCommand, io: SpanRunIo, learning: VitestRun): Promise<SpanStatus> {
  const members = await span.ready();
  if ("error" in members) return members;

  async function capture(argv: [string, ...string[]]) {
    const chunks: Buffer[] = [];
    let size = 0;
    const { exit } = await span.run({ ...command, path: argv[0], argv }, {
      ...io, output(fd, bytes) {
        if (fd === 2) return io.output?.(fd, bytes);
        size += bytes.length;
        if (size > maxBytes) throw new Error("Vitest metadata exceeds 16 MiB");
        chunks.push(bytes);
      },
    });
    if (!("status" in exit) || exit.status !== 0) return { exit };
    const decoded = decodeJsonText(Buffer.concat(chunks).toString(), { maxBytes, maxNodes: maxBytes });
    if (!decoded.ok || !Array.isArray(decoded.value)) throw new Error("Invalid Vitest metadata");
    return { data: decoded.value };
  }

  const listing = await capture(["/bin/sh", "-c", vitestDiscovery()]);
  if (!listing.data) return listing.exit;
  const sources = new Map<string, string>();
  for (const entry of listing.data) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "string" || sources.has(entry[0])) {
      throw new Error("Invalid Vitest file list");
    }
    sources.set(entry[0], entry[1]);
  }
  const files = [...sources.keys()];
  const previous = learning.previous.filter(timing => !timing.cases || timing.source === sources.get(timing.file));
  const shards = planVitest(files, members.map(({ member, cpus }) => ({ name: member, cpus })), previous);
  const directory = "/tmp/fabric-vitest-" + randomUUID();
  const script = vitestLaunch(command.argv, shards, directory, sources);
  const report = (message: string) => io.output?.(2, Buffer.from("fabric: " + message + "\n"));
  if (!shards.length || Buffer.byteLength(script) >= maxArgumentBytes) {
    const error = shards.length ? "Vitest split exceeds the guest argument limit." :
      "No suitable Vitest split. Check the Vitest 5 script and dependencies, or run --distributed for one test process.";
    return { error, neverStarted: true };
  }
  await report(`Vitest ${files.length} files, ${shards.length} shards on ${[...new Set(shards.map(s => s.target))].join(", ")}`);
  const { exit } = await span.run({ ...command, path: "/bin/sh", argv: ["/bin/sh", "-c", script] }, io);
  if (!("status" in exit) || exit.status !== 0) return exit;
  const reports = await capture(["node", "-e", readReports, ...shards.map((_, i) => `${directory}/${i}.json`)]);
  if (!reports.data) return reports.exit;
  let result;
  try {
    result = verifyVitest(files, shards, reports.data, previous, command.cwd);
  } catch (error) {
    return { error: String(error) };
  }
  for (const timing of result.timings) if (timing.cases) timing.source = sources.get(timing.file)!;
  learning.verified(result);
  await report(`Vitest ${result.passed} passed, ${result.skipped} skipped, SHA-256 ${result.digest}`);
  return exit;
}
