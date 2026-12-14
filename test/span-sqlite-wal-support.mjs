import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

const SQLITE_IOERR_SHMMAP = 5386;
const commits = 24;

async function guestNode(directory) {
  await mkdir(join(directory, "lib"), { recursive: true });
  await copyFile(process.execPath, join(directory, "node"));
  await chmod(join(directory, "node"), 0o755);
  const ldd = spawnSync("ldd", [process.execPath], { encoding: "utf8" });
  const loader = /^\s*(\/\S*ld-linux\S*) \(0x/m.exec(ldd.stdout)?.[1];
  if (ldd.status !== 0 || !loader) return "/data/.node/node";
  for (const [, library] of ldd.stdout.matchAll(/ => (\/\S+) \(0x/g)) await copyFile(library, join(directory, "lib", basename(library)));
  await copyFile(loader, join(directory, "ld.so"));
  return "/data/.node/ld.so --library-path /data/.node/lib /data/.node/node";
}

const controller = node => `N="${node} /data/roles.mjs"; M=/data/.tools/mapwrite
on() { member=$1; shift; FABRIC_SPAN=$member "$@"; }
arrived() { until [ -e "$1" ]; do sleep 0.05; done; }
probe() { echo "=== probe $1 $(on $1 $M try $2)"; }
finish() { on local $N read $1; on remote $N read $1; }
overlap() {
  d=$3/$4; mkdir -p $d; echo "=== case $4 $3"; on local $N init $d
  on $1 $N holder $d > $d/holder.json & holding=$!
  arrived $d/holder.ready
  on $2 $N writer $d 1 ${commits}
  probe $1 $d/wal.db-shm; probe $2 $d/wal.db-shm
  : > $d/holder.release; wait $holding; cat $d/holder.json
  acked=$(wc -l < $d/acks.log)
  [ "$acked" -eq ${commits} ] || on $2 $N writer $d $((acked + 1)) ${commits}
  finish $d
}
writer_first() {
  d=$3/$4; mkdir -p $d; echo "=== case $4 $3"; on local $N init $d
  on $1 $N writer $d 1 ${commits} go > $d/writer.json & writing=$!
  arrived $d/writer.paused
  on $2 $N holder $d > $d/holder.json & holding=$!
  arrived $d/holder.ready
  probe $1 $d/wal.db-shm; probe $2 $d/wal.db-shm
  : > $d/go; wait $writing; cat $d/writer.json
  : > $d/holder.release; wait $holding; cat $d/holder.json
  finish $d
}
handoff() {
  d=$1/handoff; mkdir -p $d; echo "=== case handoff $1"; on local $N init $d
  on local $N writer $d 1 ${commits / 2}; on remote $N writer $d ${commits / 2 + 1} ${commits}
  finish $d
}
for storage in /tmp/sqlite /data/sqlite; do
  overlap remote local $storage holder-on-the-other-member
  overlap local remote $storage writer-on-the-other-member
  writer_first local remote $storage writer-first
  overlap local local $storage same-member
  handoff $storage
done
`;

export async function prepareSqliteExport(root, mapwrite) {
  await mkdir(join(root, ".tools"), { recursive: true });
  await copyFile(mapwrite, join(root, ".tools/mapwrite"));
  await chmod(join(root, ".tools/mapwrite"), 0o755);
  await copyFile(new URL("./fixtures/sqlite-wal-roles.mjs", import.meta.url), join(root, "roles.mjs"));
  await writeFile(join(root, "controller.sh"), controller(await guestNode(join(root, ".node"))));
}

export const sqliteSpanCommand = ["/bin/sh", "/data/controller.sh"];

const everyId = Array.from({ length: commits + 1 }, (_, id) => id);

const expectedOutcomes = {
  "holder-on-the-other-member": {
    holder: "remote", writers: ["local", "local"], refused: "writer", probes: ["remote MAPPED", "local REFUSED EAGAIN"],
  },
  "writer-on-the-other-member": {
    holder: "local", writers: ["remote", "remote"], refused: "writer", probes: ["local MAPPED", "remote REFUSED EAGAIN"],
  },
  "writer-first": {
    holder: "remote", writers: ["local"], refused: "holder", probes: ["local MAPPED", "remote REFUSED EAGAIN"],
  },
  "same-member": {
    holder: "local", writers: ["local"], refused: null, probes: ["local MAPPED", "local MAPPED"],
  },
  handoff: { holder: null, writers: ["local", "remote"], refused: null, probes: [] },
};

function cases(stdout) {
  const found = [];
  for (const line of stdout.split("\n")) {
    if (line.startsWith("=== case ")) found.push({ name: line.slice(9), roles: [], probes: [] });
    else if (line.startsWith("=== probe ")) {
      const words = line.slice(10).split(" ");
      found.at(-1).probes.push(words.slice(0, words[1] === "MAPPED" ? 2 : 3).join(" "));
    }
    else if (line.startsWith("{")) found.at(-1).roles.push(JSON.parse(line));
  }
  return found;
}

export function verifySqliteSpan(stdout, stderr = "") {
  const ran = cases(stdout);
  assert.deepEqual(ran.map(({ name }) => name), ["/tmp/sqlite", "/data/sqlite"].flatMap(storage =>
    Object.keys(expectedOutcomes).map(name => `${name} ${storage}`)),
    stdout + stderr);

  let refusals = 0, guests;
  for (const { name, roles, probes } of ran) {
    const context = `${name}\n${JSON.stringify({ roles, probes }, null, 1)}`;
    const want = expectedOutcomes[name.slice(0, name.indexOf(" "))];
    assert.ok(want, context);
    const [init] = roles;
    assert.deepEqual([init?.role, init?.journalMode, init?.seen], ["init", "wal", [0]], context);
    const reads = roles.filter(({ role }) => role === "read");
    const writers = roles.filter(({ role }) => role === "writer");
    const holders = roles.filter(({ role }) => role === "holder");
    assert.equal(reads.length, 2, context);
    assert.equal(roles.length, 1 + reads.length + writers.length + holders.length, `a role the checks do not read: ${context}`);
    const [local, remote] = reads.map(({ boot }) => boot);
    assert.equal(local, init.boot, context);
    assert.notEqual(remote, local, context);
    const member = { [local]: "local", [remote]: "remote" };
    assert.deepEqual(guests ??= { local, remote }, { local, remote }, `every case ran in the same two guests: ${context}`);

    assert.deepEqual(holders.map(({ boot }) => member[boot]), want.holder ? [want.holder] : [], `the holders this case needs: ${context}`);
    assert.deepEqual(writers.map(({ boot }) => member[boot]), want.writers, `the writers this case needs, on their members: ${context}`);
    assert.deepEqual(probes, want.probes, `the mapping each member saw: ${context}`);

    const acked = writers.flatMap(writer => writer.acked);
    for (const read of reads) {
      assert.deepEqual(acked.filter(id => !read.seen?.includes(id)), [], `acknowledged commits are missing on ${member[read.boot]}: ${context}`);
      assert.deepEqual([read.error, read.integrity, read.journalMode, read.seen], [null, ["ok"], "wal", everyId], context);
    }
    assert.deepEqual(acked, everyId.slice(1), `each ID is acknowledged once, in order: ${context}`);
    if (name.startsWith("handoff")) {
      assert.deepEqual(writers.map(writer => writer.acked.length), [commits / 2, commits / 2],
        `each member of the handoff committed its half: ${context}`);
    }

    const failed = roles.filter(role => role.error || role.closeError);
    if (!want.refused) {
      assert.deepEqual(failed, [], context);
      continue;
    }
    assert.equal(failed.length, 1, `one member must be refused the mapping the other holds: ${context}`);
    const [refused] = failed;
    assert.equal(refused.role, want.refused, `another role than this case refuses failed: ${context}`);
    assert.deepEqual([refused.error?.errcode, refused.closeError], [SQLITE_IOERR_SHMMAP, null], context);
    assert.deepEqual(refused.role === "writer" ? refused.acked : refused.first, refused.role === "writer" ? [] : null,
      `the refused role had read and written nothing: ${context}`);
    const holding = member[(refused.role === "writer" ? holders : writers)[0].boot];
    assert.notEqual(member[refused.boot], holding, context);
    assert.ok(probes.includes(`${holding} MAPPED`) && probes.includes(`${member[refused.boot]} REFUSED EAGAIN`),
      `the refusal is witnessed on both members: ${context}`);
    if (refused.role === "holder") assert.equal(refused.held, null, context);
    else assert.deepEqual(holders[0].first, [0], context);
    refusals++;
  }
  assert.equal(refusals, 6);
  return { cases: ran.length, refusals, commits: ran.length * commits, guests };
}
