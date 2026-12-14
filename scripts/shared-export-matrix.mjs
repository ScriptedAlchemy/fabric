// What a guest sees right after another guest changed a file both mount from one export.
//
//   node scripts/shared-export-matrix.mjs wasm [timed|none]    two Wasm guests from the built checkout
//   node scripts/shared-export-matrix.mjs native               two native VM guests (KVM or VZ)
//
// Each row changes the export from the writer guest. The reader warms every name it will look at,
// positive and negative, and their pages, before the change. Its next command after the writer's
// command returned is compared with the host's view of the directory. The writer's command must exit 0.
// Exit 1 if any cell differs.
// The mapped row writes through a shared writable mapping, as the kernel build's relacheck does,
// with the static linux/arm64 program `mapwrite` from native/span/test/mapwrite.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, copyFile, link, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fabricHome } from "@fabric/provider/provider-identity";
import { stagingDirectory } from "../packages/cli/src/staging.ts";

// `host` is what each name must hold on the host after the change: its bytes, or null when it must not exist.
export const rows = [
  { row: "create", setup: {}, names: ["new"], op: "printf hello > new", host: { new: "hello" } },
  { row: "grow", setup: { f: "upd" }, names: ["f"], op: "printf updated > f", host: { f: "updated" } },
  { row: "truncate", setup: { f: "updated" }, names: ["f"], op: "truncate -s 3 f", host: { f: "upd" } },
  { row: "rewrite", setup: { f: "aaaa" }, names: ["f"], op: "printf bbbb > f", host: { f: "bbbb" } },
  { row: "rename", setup: { a: "moved" }, names: ["a", "b"], op: "mv a b", host: { a: null, b: "moved" } },
  { row: "unlink", setup: { f: "gone" }, names: ["f"], op: "rm f", host: { f: null } },
  { row: "mkdir", setup: {}, names: ["d"], op: "mkdir d && printf x > d/x", host: { "d/x": "x" } },
  { row: "rmdir", setup: { d: { x: "x" } }, names: ["d"], op: "rm d/x && rmdir d", host: { d: null } },
  { row: "mode", setup: { f: "x" }, names: ["f"], op: "chmod 755 f", host: { f: "x" } },
  // The reader runs the program the writer just wrote and closed.
  { row: "exec", setup: {}, names: ["x"], op: "printf '#!/bin/sh\\necho ran\\n' > x && chmod 755 x", run: { name: "x", prints: "ran" },
    host: { x: "#!/bin/sh\necho ran\n" } },
  { row: "replace", setup: { f: "old" }, names: ["f", ".f.new"], op: "printf new > .f.new && mv .f.new f", host: { f: "new", ".f.new": null } },
  { row: "mapped", setup: { f: "aaaaaaaa" }, names: ["f"], op: "../.tools/mapwrite write f bbbb", host: { f: "bbbbaaaa" } },
  { row: "mapped-append", setup: { f: "aaaaaaaa" }, names: ["f"], op: "../.tools/mapwrite write f bbbb tail", host: { f: "bbbbaaaatail" } },
];
export const columns = ["op", "host", "stat", "read", "list", "run"];

const digest = bytes => createHash("sha256").update(bytes).digest("hex").slice(0, 12);

async function place(dir, tree) {
  for (const [name, value] of Object.entries(tree)) {
    if (typeof value === "string") await writeFile(join(dir, name), value);
    else {
      await mkdir(join(dir, name));
      await place(join(dir, name), value);
    }
  }
}

// One line per cell. A directory's read cell is its listing.
function observe(at, row, names, run) {
  const dir = `${at}/${row}`;
  return names.map(name => `p=${dir}/${name}; if s=$(stat -c '%F %s %a' $p 2>/dev/null); then case "$s" in `
    + `directory*) echo "stat ${name} dir"; echo "read ${name} $(ls -a1 $p | tr '\\n' ' ')";; `
    + `*) echo "stat ${name} $s"; echo "read ${name} $(cat $p | sha256sum | cut -c1-12)";; esac; `
    + `else echo "stat ${name} ENOENT"; echo "read ${name} ENOENT"; fi`)
    .concat(`echo "list $(ls -a1 ${dir} | tr '\\n' ' ')"`)
    .concat(run ? [`echo "run $(cd ${dir} && ./${run.name} 2>&1 || echo failed $?)"`] : []).join("; ");
}

async function hostView(root, row, names, run) {
  const dir = join(root, row), lines = [];
  const listing = async path => [".", "..", ...(await readdir(path)).sort()].join(" ");
  for (const name of names) {
    const info = await stat(join(dir, name)).catch(() => undefined);
    if (!info) lines.push(`stat ${name} ENOENT`, `read ${name} ENOENT`);
    else if (info.isDirectory()) lines.push(`stat ${name} dir`, `read ${name} ${await listing(join(dir, name))}`);
    else lines.push(`stat ${name} regular file ${info.size} ${(info.mode & 0o777).toString(8)}`, `read ${name} ${digest(await readFile(join(dir, name)))}`);
  }
  lines.push(`list ${await listing(dir)}`);
  if (run) lines.push(`run ${run.prints}`);
  return lines;
}

/**
 * `writer` and `reader` run a shell command and return its stdout; both mount `root` at `at`. `mapwrite` is the host
 * path of the static linux/arm64 mapwrite program.
 */

async function copyTool(root, toolPath, name) {
  await mkdir(join(root, ".tools"), { recursive: true });
  await copyFile(toolPath, join(root, ".tools", name));
  await chmod(join(root, ".tools", name), 0o755);
}

export async function runAppendSemantics({ root, writer, reader, at = "/work" }) {
  for (const create of [false, true]) {
    const dir = create ? "append-create" : "append-open";
    const path = join(root, dir);
    await rm(path, { recursive: true, force: true });
    await mkdir(path);
    if (!create) await writeFile(join(path, "records"), "original\n");
    const command = member => {
      const peer = member === "A" ? "B" : "A";
      return `(set -e; cd ${at}/${dir}; ` +
        (create && member === "B" ? "until [ -e A.ready ]; do sleep 0.025; done; " : "") +
        `exec 3>> records; touch ${member}.ready; until [ -e ${peer}.ready ]; do sleep 0.025; done; ` +
        `for i in $(seq 1 32); do printf '${member}:%04d\\n' "$i" >&3; done; echo appends-finished)`;
    };
    const outputs = await Promise.all([writer(command("A")), reader(command("B"))]);
    const bytes = await readFile(join(path, "records"), "utf8");
    const lines = bytes.split("\n");
    const records = ["A", "B"].flatMap(member => Array.from({ length: 32 }, (_, i) => `${member}:${String(i + 1).padStart(4, "0")}`));
    if (lines.pop() !== "" || (!create && lines.shift() !== "original") ||
        outputs.some(output => !output.includes("appends-finished")) || lines.sort().join("\n") !== records.join("\n")) {
      throw new Error(`Concurrent append failed for ${dir}: ${JSON.stringify({ outputs, bytes })}`);
    }
  }
}

/** One member's exclusive record lock is visible to the other; killing the holder releases it. */
export async function runLockSemantics({ root, writer, reader, lockproof, at = "/work", holder = writer, contender = reader }) {
  const dir = "lock-semantics";
  await rm(join(root, dir), { recursive: true, force: true });
  await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, dir, "lock"), "locked\n");
  await copyTool(root, lockproof, "lockproof");
  const tool = "../.tools/lockproof";
  const command = `cd ${at}/${dir} && ${tool}`;
  const held = await holder(`cd ${at}/${dir} && (${tool} hold lock > holder.out 2>&1 </dev/null & pid=$!; until [ -f holder.out ] && grep -q LOCKED holder.out; do kill -0 "$pid" || exit 1; sleep 0.025; done; cat holder.out)`);
  const pid = Number(/^LOCKED (\d+)$/m.exec(held)?.[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return { ok: false, held };
  const conflict = await contender(`${command} contend lock`);
  await holder(`kill -9 ${pid}`);
  const acquired = await contender(`${command} acquire lock`);
  return { ok: /CONTENDED/.test(conflict) && /ACQUIRED/.test(acquired), held, conflict, acquired };
}

export async function runMappingClaims({ root, holder, contender, mapwrite, at = "/work" }) {
  const dir = "mapping-claims";
  await rm(join(root, dir), { recursive: true, force: true });
  await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, dir, "index"), "OOOOOOOO");
  await link(join(root, dir, "index"), join(root, dir, "index-link"));
  await writeFile(join(root, dir, "other"), "unrelated");
  await copyTool(root, mapwrite, "mapwrite");
  const tool = `cd ${at}/${dir} && ../.tools/mapwrite`;
  const steps = [];
  const expect = (step, got, want) => steps.push({ step, ok: got.trim() === want, got: got.trim(), want });
  const attempt = async (step, guest, file, want) => expect(step, await guest(`${tool} try ${file}`), want);
  const pidGoneOrZombie = pid => `while [ -d /proc/${pid} ] && ! grep -q '^State:[[:space:]]*Z' /proc/${pid}/status 2>/dev/null; do sleep 0.025; done`;
  let holds = 0;
  const mappedPid = (output, mode) => {
    const pid = Number(/^MAPPED (\d+) /m.exec(output)?.[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`mapwrite hold ${mode} did not map: ${output}`);
    return pid;
  };
  const mappedLine = output => (/^MAPPED .*$/m.exec(output)?.[0] ?? "").trim();
  const hold = async (guest, mode = "") => {
    const out = `hold-${++holds}`;
    const run = `${tool} hold index ${out}.stop ${mode} > ${out}.out 2>&1 </dev/null`;
    if (mode === "fork") {
      const started = await guest(`${run}; echo "parent $?"; cat ${at}/${dir}/${out}.out`);
      if (!/^parent 0$/m.test(started)) throw new Error(`mapwrite hold fork did not exit 0: ${started}`);
      const child = mappedPid(started, mode);
      return { started: mappedLine(started), release: () => guest(`kill -9 ${child}; ${pidGoneOrZombie(child)}`) };
    }
    const started = await guest(`${run} & pid=$!; ` +
      `until [ -f ${at}/${dir}/${out}.out ] && grep -q MAPPED ${at}/${dir}/${out}.out; do kill -0 "$pid" || break; sleep 0.025; done; cat ${at}/${dir}/${out}.out`);
    const pid = mappedPid(started, mode);
    return { started: started.trim(), release: () => guest(`cd ${at}/${dir} && : > ${out}.stop && ${pidGoneOrZombie(pid)}`) };
  };
  const refused = "REFUSED EAGAIN";

  let held = await hold(holder);
  expect("the holder mapped the file", held.started.replace(/ \d+ /, " "), "MAPPED OOOOOOOO");
  await attempt("another guest is refused while the holder maps", contender, "index", refused);
  await attempt("another guest is refused through a hard link", contender, "index-link", refused);
  await attempt("a second process of the holder's guest maps the same pages", holder, "index", "MAPPED OOOOOOOO");
  await attempt("the holder's guest has a second page cache for a hard link", holder, "index-link", refused);
  await attempt("another file is not claimed", contender, "other", "MAPPED unrelate");
  expect("a refused guest still writes without a mapping", await contender(`cd ${at}/${dir} && printf W | dd of=index bs=1 seek=7 conv=notrunc 2>/dev/null && cat index`), "OOOOOOOW");
  await held.release();
  await attempt("the file is handed over when the holder exits", contender, "index", "MAPPED OOOOOOOW");

  for (const order of [[0, 1], [1, 0]]) {
    const pair = [await hold(holder), await hold(holder)];
    await attempt(`two holders refuse another guest (${order})`, contender, "index", refused);
    await pair[order[0]].release();
    await attempt(`one holder left still refuses (${order})`, contender, "index", refused);
    await pair[order[1]].release();
    await attempt(`the last close hands the file over (${order})`, contender, "index", "MAPPED OOOOOOOW");
  }

  held = await hold(holder, "ro");
  await attempt("a read-only view of a writable descriptor refuses another guest", contender, "index", refused);
  await held.release();
  held = await hold(holder, "fork");
  await attempt("the forked child alone refuses another guest once its parent has exited", contender, "index", refused);
  await held.release();
  await attempt("the file is handed over when the child dies", contender, "index", "MAPPED OOOOOOOW");

  const relayed = await holder(`${tool} relay index relay.go > relay.out 2>&1 </dev/null & pid=$!; ` +
    `until [ -f ${at}/${dir}/relay.out ] && grep -q WAITING ${at}/${dir}/relay.out; do kill -0 "$pid" || break; sleep 0.025; done; cat ${at}/${dir}/relay.out; echo "pid $pid"`);
  expect("the holder mapped its old view", relayed.trim().split("\n")[0] ?? "", "WAITING OOOOOOOW");
  const relay = /^pid (\d+)$/m.exec(relayed)?.[1];
  expect("the other guest wrote through its own mapping", await contender(`${tool} write index NNNN; echo "exit $?"`), "exit 0");
  expect("the owner holds the write", await readFile(join(root, dir, "index"), "utf8"), "NNNNOOOW");
  expect("a descriptor opened before the handover maps the new pages",
    await holder(`cd ${at}/${dir} && : > relay.go && ${pidGoneOrZombie(relay)}; tail -n 2 relay.out | tr '\n' ' '`),
    "SECOND NNNNOOOW VIEW NNNNOOOW");
  return steps.filter(step => !step.ok);
}

export async function runMatrix({ root, writer, reader, mapwrite, at = "/work" }) {
  await mkdir(join(root, ".tools"), { recursive: true });
  await copyFile(mapwrite, join(root, ".tools/mapwrite"));
  await chmod(join(root, ".tools/mapwrite"), 0o755);
  const cells = [];
  for (const { row, setup, names, op, run, host } of rows) {
    await rm(join(root, row), { recursive: true, force: true });
    await mkdir(join(root, row));
    await place(join(root, row), setup);
    await reader(observe(at, row, names, run));
    const status = (await writer(`cd ${at}/${row} && ${op}; echo "op $?"`)).trimEnd().split("\n").at(-1);
    cells.push({ row, column: "op", ok: status === "op 0", got: status, want: "op 0" });
    for (const [name, bytes] of Object.entries(host)) {
      const held = await readFile(join(root, row, name), "utf8").catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
      cells.push({ row, column: "host", ok: held === bytes, got: `${name} ${JSON.stringify(held)}`, want: `${name} ${JSON.stringify(bytes)}` });
    }
    const got = (await reader(observe(at, row, names, run))).trimEnd().split("\n").map(line => line.trimEnd());
    const want = await hostView(root, row, names, run);
    want.forEach((line, index) => cells.push({ row, column: line.split(" ")[0], ok: got[index] === line, got: got[index], want: line }));
  }
  return cells;
}

export function matrixTable(cells) {
  return [`| row | ${columns.join(" | ")} |`, `|---|${columns.map(() => "---").join("|")}|`,
    ...rows.map(({ row }) => `| ${row} | ${columns.map(column => {
      const found = cells.filter(cell => cell.row === row && cell.column === column);
      return found.length === 0 ? "-" : found.every(cell => cell.ok) ? "ok" : column === "op" ? "failed" : "stale";
    }).join(" | ")} |`),
  ].join("\n");
}

async function wasmGuests(root, cache) {
  const { randomBytes } = await import("node:crypto");
  const { createFilesystemServer } = await import("@fabric/provider/filesystem-provider");
  const { bootNodeMachine, loadNodeRemote } = await import("@fabric/client/node");
  const { federationDirectory } = await import("./federation-inputs.mjs");
  const token = randomBytes(32).toString("hex");
  const lifetime = new AsyncDisposableStack();
  try {
    const storage = lifetime.use(await createFilesystemServer({ root, token }));
    storage.listen(0, "127.0.0.1");
    await once(storage, "listening");
    const manifest = pathToFileURL(join(federationDirectory, "node/mf-manifest.json"));
    const { openFilesystem } = await loadNodeRemote(manifest, "filesystem");
    const guest = async () => {
      const vm = await bootNodeMachine(manifest, { cpus: 1, memoryMiB: 256 });
      lifetime.defer(() => vm.stop());
      await vm.mount("/work", openFilesystem(`http://127.0.0.1:${storage.address().port}`, { token }), { cache });
      return async command => {
        const result = await vm.exec("sh", ["-c", command]);
        if (result.exitCode !== 0) throw new Error(`${command}: ${result.stderr}`);
        return result.stdout;
      };
    };
    const writer = await guest();
    const reader = await guest();
    const owned = lifetime.move();
    return { writer, reader, close: () => owned.disposeAsync() };
  } finally {
    await lifetime.disposeAsync();
  }
}

export async function nativeGuests(root) {
  const { runNativeJob } = await import("../packages/guest/src/native-job.ts");
  const { nodeFs } = await import("../packages/guest/src/filesystem.ts");
  const guests = [];
  const controller = new AbortController();
  const settled = () => Promise.allSettled(guests.map(({ run }) => run));
  const close = async () => {
    try {
      await Promise.all(guests.map(({ end }) => end()));
    } catch (error) {
      controller.abort(error);
      await settled();
      throw error;
    }
    await settled();
  };
  const guest = async () => {
    const marker = "\n__fabric_matrix_done__\n";
    let output = "", input, ready, pending;
    const started = new Promise(resolve => { ready = resolve; });
    const run = runNativeJob("sh", [], { cpus: 1, memoryMiB: 512, signal: controller.signal, exportMounts: [{ fs: nodeFs(root), guest: "/work" }],
      onStdin(writer) { input = writer; ready(); },
      onStdout(data) {
        output += data;
        const end = output.indexOf(marker);
        if (end >= 0 && pending) { const { resolve } = pending; pending = undefined; resolve(output.slice(0, end + 1)); output = output.slice(end + marker.length); }
      },
      onStderr(data) { process.stderr.write(data); } });
    // A guest that exits settles the command it was running, so a caller never waits on a reply that cannot come.
    let gone;
    const exited = run.then(result => new Error(`The native guest exited with status ${result.exitCode}`), error => error)
      .then(error => { gone = error; pending?.reject(error); pending = undefined; });
    guests.push({ run: exited, end: () => input?.end() });
    await Promise.race([started, exited.then(() => { throw gone; })]);
    return async command => {
      if (gone) throw gone;
      const reply = new Promise((resolve, reject) => { pending = { resolve, reject }; });
      await input.write(Buffer.from(`${command}; printf '\\n__fabric_matrix_done__\\n'\n`));
      return reply;
    };
  };
  try {
    return { writer: await guest(), reader: await guest(), close };
  } catch (error) {
    controller.abort(error);
    await settled();
    throw error;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [backend, cache = "timed"] = process.argv.slice(2);
  if (!["wasm", "native"].includes(backend) || !["timed", "none"].includes(cache)) {
    throw new Error("Usage: node scripts/shared-export-matrix.mjs wasm [timed|none] | native");
  }
  const { buildMapwrite } = await import("./build-span.mjs");
  const lifetime = new AsyncDisposableStack();
  try {
    const staging = await stagingDirectory(fabricHome(), "shared-export-matrix");
    const scratch = await mkdtemp(join(staging, "run-"));
    lifetime.defer(() => rm(scratch, { recursive: true, force: true }));
    const root = join(scratch, "root");
    await mkdir(root);
    const guests = backend === "wasm" ? await wasmGuests(root, cache) : await nativeGuests(root);
    lifetime.defer(guests.close);
    const mapwrite = buildMapwrite(join(scratch, "tools"));
    const cells = await runMatrix({ root, writer: guests.writer, reader: guests.reader, mapwrite });
    for (const cell of cells.filter(cell => !cell.ok)) console.log(`${cell.row} ${cell.column}: got ${JSON.stringify(cell.got)}, host ${JSON.stringify(cell.want)}`);
    console.log(`${backend}${backend === "wasm" ? ` cache=${cache}` : ""}\n${matrixTable(cells)}`);
    process.exitCode = cells.every(cell => cell.ok) ? 0 : 1;
  } finally {
    await lifetime.disposeAsync();
  }
}
