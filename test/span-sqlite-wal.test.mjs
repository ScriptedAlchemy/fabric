import "./private-home.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { kvmUnavailable } from "@fabric/guest/linux-image";
import { checkNative } from "../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { publishExport } from "../packages/cli/src/share.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { buildMapwrite, spanBuildUnavailable } from "../scripts/build-span.mjs";
import { needsFederationBuild } from "./built-checkout.mjs";
import { prepareSqliteExport, sqliteSpanCommand, verifySqliteSpan } from "./span-sqlite-wal-support.mjs";
import { readHostAvailableMemoryMiB } from "../packages/provider/src/host-memory.ts";

const kvm = process.platform === "linux" && process.arch === "arm64" && !await kvmUnavailable();
const native = kvm ? await checkNative() : undefined;
const skip = unixSocketUnavailable || needsFederationBuild || (!native?.available && "needs ARM64 KVM for native Span") || (spanBuildUnavailable() ?? false);

test("a SQLite WAL database on span storage keeps every commit it acknowledged", { skip }, async t => {
  await using fleet = await startLoopbackFleet(t.signal, ["--memory-floor-mib",
    String(Math.max(0, Math.min(20_480, (readHostAvailableMemoryMiB() ?? 0) - 4096)))]);
  await fleet.join("fleet-2");
  const root = join(fleet.directory, "shared");
  await prepareSqliteExport(root, buildMapwrite(join(fleet.directory, "tools")));
  const { response } = await publishExport(fleet.home, { name: "sqlite-proof", directory: root, mode: "rw", allow: "enrolled", ttlMs: 60 * 60_000 });
  t.after(() => response.destroy());
  const { stdout, stderr } = await fleet.run(["span", "--provider", "fleet-1", "--provider", "fleet-2", "--origin", "fleet-1",
    "--backend", "native-vm", "--cpus", "2", "--memory-mib", "1024", "--mount", "sqlite-proof:/data", "--", ...sqliteSpanCommand]);
  const { cases, refusals, commits } = verifySqliteSpan(stdout, stderr);
  t.diagnostic(`${cases} cases, ${refusals} refusals at the index mapping, ${commits} acknowledged commits read back on both members`);
});

const boots = { local: "11111111-1111-1111-1111-111111111111", remote: "22222222-2222-2222-2222-222222222222" };
const everyId = Array.from({ length: 25 }, (_, id) => id);
const settled = { error: null, closeError: null };
const refused = { error: { errcode: 5386, message: "disk I/O error" }, closeError: null };
const line = (role, member, fields) => JSON.stringify({ role, pid: 100, boot: boots[member], ...fields });
const read = member => line("read", member, { seen: everyId, integrity: ["ok"], journalMode: "wal", error: null });
const writer = (member, from, to, outcome = settled) => line("writer", member, {
  from, to, acked: outcome === refused ? [] : Array.from({ length: to - from + 1 }, (_, i) => from + i), ...outcome,
});
const holder = (member, outcome = settled) => line("holder", member,
  outcome === refused ? { first: null, held: null, ...outcome } : { first: [0], held: [0], ...outcome });
const ranCase = (name, storage, body) =>
  [`=== case ${name} ${storage}`, line("init", "local", { journalMode: "wal", seen: [0] }), ...body, read("local"), read("remote")];
const overlap = (holderAt, writerAt, storage, name) => ranCase(name, storage, holderAt === writerAt
  ? [writer(writerAt, 1, 24), `=== probe ${holderAt} MAPPED ........`, `=== probe ${writerAt} MAPPED ........`, holder(holderAt)]
  : [writer(writerAt, 1, 24, refused), `=== probe ${holderAt} MAPPED ........`, `=== probe ${writerAt} REFUSED EAGAIN`,
    holder(holderAt), writer(writerAt, 1, 24)]);

function transcript(edit = text => text) {
  const lines = ["/tmp/sqlite", "/data/sqlite"].flatMap(storage => [
    ...overlap("remote", "local", storage, "holder-on-the-other-member"),
    ...overlap("local", "remote", storage, "writer-on-the-other-member"),
    ...ranCase("writer-first", storage, ["=== probe local MAPPED ........", "=== probe remote REFUSED EAGAIN",
      writer("local", 1, 24), holder("remote", refused)]),
    ...overlap("local", "local", storage, "same-member"),
    ...ranCase("handoff", storage, [writer("local", 1, 12), writer("remote", 13, 24)]),
  ]);
  return `${edit(lines).join("\n")}\n`;
}

test("the SQLite span checks refuse a transcript that does not show the refusal and the handoff they claim", () => {
  const good = transcript();
  assert.deepEqual(verifySqliteSpan(good), { cases: 10, refusals: 6, commits: 240, guests: { local: boots.local, remote: boots.remote } });
  const swap = (from, to) => lines => lines.map(text => text === from ? to : text);
  const drop = at => lines => lines.filter(text => text !== at);
  for (const [why, edit] of [
    ["the handoff ran on one member", swap(writer("remote", 13, 24), writer("local", 13, 24))],
    ["the handoff did not split its commits", lines => lines.map(text =>
      text === writer("local", 1, 12) ? writer("local", 1, 23) : text === writer("remote", 13, 24) ? writer("remote", 24, 24) : text)],
    ["a case ran without its holder", drop(holder("local"))],
    ["a holder ran on the member its case writes from", swap(holder("remote"), holder("local"))],
    ["an acknowledged ID is missing from a member's view beside an error",
      swap(read("remote"), line("read", "remote", { seen: everyId.slice(0, 24), integrity: ["ok"], journalMode: "wal", error: { errcode: 5386, message: "disk I/O error" } }))],
    ["a refusal no probe witnessed", swap("=== probe local REFUSED EAGAIN", "=== probe local MAPPED ........")],
    ["the refused role failed for another reason", swap(writer("local", 1, 24, refused),
      writer("local", 1, 24, { error: { errcode: 5, message: "database is locked" }, closeError: null }))],
    ["a role the checks do not read", lines => [...lines.slice(0, 2), line("other", "local", {}), ...lines.slice(2)]],
  ]) {
    assert.throws(() => verifySqliteSpan(transcript(edit)), assert.AssertionError, why);
  }
});
