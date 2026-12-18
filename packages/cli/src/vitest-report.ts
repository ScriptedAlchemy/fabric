import { createHash } from "node:crypto";
import { posix } from "node:path";
import { isRecord } from "@fabric/contract/wire";
import type { Shard, Timing } from "./vitest-plan.ts";

type Status = "passed" | "skipped" | "todo";
type Case = { fullName: string; status: Status; line: number; ms: number };
type DigestRow = [file: string, fullName: string, status: Status];
type CaseTiming = NonNullable<Timing["cases"]>[number];

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const duration = (ms: unknown) => typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? ms : 0;
const validLine = (line: unknown): line is number => typeof line === "number" && Number.isSafeInteger(line) && line > 0;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function reportedCase(row: unknown): Case {
  if (!isRecord(row) || typeof row.fullName !== "string" || row.fullName.length === 0
    || (row.status !== "passed" && row.status !== "skipped" && row.status !== "todo")) {
    throw new Error("Invalid or failed Vitest assertion");
  }
  const line = isRecord(row.location) ? row.location.line : undefined;
  return { fullName: row.fullName, status: row.status, line: validLine(line) ? line : 0, ms: duration(row.duration) };
}

function fileIdentity(name: string, files: ReadonlySet<string>, project: string) {
  if (name.startsWith("/") && posix.normalize(name) === name) {
    const scratch = /^\/span-local\/vitest\.[^/]+\//.exec(name);
    if (scratch && project.startsWith("/")) {
      const cwd = posix.join(scratch[0], project, "/");
      const file = name.slice(cwd.length);
      if (name.startsWith(cwd) && files.has(file)) return { file, cwd };
      throw new Error("Vitest reported a file outside its shard");
    }
    for (let slash = name.indexOf("/"); slash >= 0; slash = name.indexOf("/", slash + 1)) {
      const file = name.slice(slash + 1);
      if (files.has(file)) return { file, cwd: name.slice(0, slash + 1) };
    }
  }
  throw new Error("Vitest reported an unexpected test file");
}

function splitSelection(shard: Shard) {
  if (shard.args.some(arg => arg.startsWith("--shard="))) return undefined;
  const lines = new Set<number>();
  let file: string | undefined;
  for (const arg of shard.args) {
    const colon = arg.lastIndexOf(":");
    const path = arg.slice(0, colon);
    const line = Number(arg.slice(colon + 1));
    if (colon <= 0 || !validLine(line) || arg !== `${path}:${line}`
      || (file !== undefined && file !== path) || lines.has(line)) {
      throw new Error("Invalid Vitest case shard");
    }
    file = path;
    lines.add(line);
  }
  if (file === undefined) throw new Error("Empty Vitest case shard");
  return { file, lines };
}

function caseTimings(cases: readonly Case[]): CaseTiming[] | undefined {
  const lines = new Set<number>();
  const ids = new Set<string>();
  const timings: CaseTiming[] = [];
  for (const { line, fullName, ms, status } of cases) {
    if (status !== "passed" || line === 0 || lines.has(line)) return undefined;
    const id = sha256(fullName);
    if (ids.has(id)) return undefined;
    ids.add(id);
    lines.add(line);
    timings.push({ line, id, ms });
  }
  return timings.length ? timings.sort((a, b) => a.line - b.line) : undefined;
}

export function verifyVitest(files: readonly string[], shards: readonly Shard[], reports: readonly unknown[], previous: readonly Timing[], project = "")
  : { timings: Timing[]; passed: number; skipped: number; digest: string } {
  const expectedFiles = new Set(files);
  if (!shards.length || reports.length !== shards.length || expectedFiles.size !== files.length) {
    throw new Error("Invalid Vitest report coverage");
  }
  const selections = shards.map(splitSelection);
  const splitFile = selections.find(selection => selection !== undefined)?.file;
  const prior = splitFile === undefined ? undefined : previous.find(timing => timing.file === splitFile);
  const history = prior?.cases;
  const expectedCases = new Map(history?.map(({ line, id }) => [line, id]));
  const assigned = new Set<number>();
  for (const selection of selections) {
    if (!selection) continue;
    if (selection.file !== splitFile || !expectedFiles.has(selection.file)) throw new Error("Invalid Vitest split file");
    for (const line of selection.lines) {
      if (!expectedCases.has(line) || assigned.has(line)) throw new Error("Invalid Vitest case assignment");
      assigned.add(line);
    }
  }
  if (splitFile !== undefined && (assigned.size !== history?.length
    || new Set(expectedCases.values()).size !== assigned.size)) {
    throw new Error("Incomplete or duplicate Vitest case assignment");
  }

  const filesRun = new Map<string, Timing>();
  const splitCases: CaseTiming[] = [];
  const rows: DigestRow[] = [];
  let passed = 0;
  function record(file: string, { fullName, status }: Case) {
    rows.push([file, fullName, status]);
    if (status === "passed") passed++;
  }

  for (let index = 0; index < reports.length; index++) {
    const report = reports[index];
    const selection = selections[index];
    if (!isRecord(report) || report.success !== true || !Array.isArray(report.testResults)
      || (selection && report.testResults.length !== 1)) {
      throw new Error(`Invalid or failed Vitest report for shard ${index + 1}`);
    }
    let cwd: string | undefined;
    for (const result of report.testResults as unknown[]) {
      if (!isRecord(result) || typeof result.name !== "string" || !Array.isArray(result.assertionResults) || result.status !== "passed") {
        throw new Error("Invalid or failed Vitest file result");
      }
      const identity = fileIdentity(result.name, expectedFiles, project);
      const { file } = identity;
      if (cwd !== undefined && cwd !== identity.cwd) throw new Error("Inconsistent Vitest report directory");
      cwd = identity.cwd;
      const cases = (result.assertionResults as unknown[]).map(reportedCase);
      if (selection) {
        if (file !== selection.file || cases.length !== expectedCases.size) throw new Error("Incomplete Vitest split report");
        const seen = new Set<number>();
        for (const test of cases) {
          const { line, fullName, status, ms } = test;
          const id = sha256(fullName);
          const selected = selection.lines.has(line);
          if (seen.has(line) || expectedCases.get(line) !== id || status !== (selected ? "passed" : "skipped")) {
            throw new Error("Vitest split report disagrees with the case assignment or history");
          }
          seen.add(line);
          if (selected) {
            record(file, test);
            splitCases.push({ line, id, ms });
          }
        }
      } else {
        if (file === splitFile || filesRun.has(file)) throw new Error("Duplicate Vitest test file");
        const { startTime, endTime } = result;
        const ms = typeof startTime === "number" && typeof endTime === "number" ? duration(endTime - startTime) : 0;
        const details = caseTimings(cases);
        filesRun.set(file, details ? { file, ms, cases: details } : { file, ms });
        for (const test of cases) record(file, test);
      }
    }
  }
  if (splitFile !== undefined) {
    const setup = Math.max(0, prior!.ms - history!.reduce((total, test) => total + test.ms, 0));
    const ms = splitCases.reduce((total, test) => total + test.ms, setup);
    if (!Number.isFinite(ms)) throw new Error("Invalid Vitest split duration");
    filesRun.set(splitFile, { file: splitFile, ms, cases: splitCases.sort((a, b) => a.line - b.line) });
  }
  if (filesRun.size !== expectedFiles.size) throw new Error("Incomplete Vitest file coverage");
  const timings = [...filesRun.values()].sort((a, b) => b.ms - a.ms || compare(a.file, b.file));
  let detailSlots = splitFile === undefined ? 3 : 2;
  for (const timing of timings) {
    if (timing.file === splitFile || !timing.cases) continue;
    if (detailSlots > 0) detailSlots--;
    else delete timing.cases;
  }
  rows.sort((a, b) => compare(a[0], b[0]) || compare(a[1], b[1]) || compare(a[2], b[2]));
  return { timings, passed, skipped: rows.length - passed, digest: sha256(JSON.stringify(rows)) };
}
