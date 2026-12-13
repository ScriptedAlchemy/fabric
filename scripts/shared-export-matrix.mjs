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
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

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
  { row: "mapped", setup: { f: "aaaaaaaa" }, names: ["f"], op: "../.tools/mapwrite f bbbb", host: { f: "bbbbaaaa" } },
  { row: "mapped-append", setup: { f: "aaaaaaaa" }, names: ["f"], op: "../.tools/mapwrite f bbbb tail", host: { f: "bbbbaaaatail" } },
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
  const held = await holder(`cd ${at}/${dir} && (${tool} hold lock > holder.out 2>&1 </dev/null & pid=$!; until grep -q LOCKED holder.out; do kill -0 "$pid" || exit 1; sleep 0.025; done; cat holder.out)`);
  const pid = Number(/^LOCKED (\d+)$/m.exec(held)?.[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return { ok: false, held };
  // The holder acquires its lock before publishing its PID. The second guest checks both F_GETLK and F_SETLK.
  const conflict = await contender(`${command} contend lock`);
  await holder(`kill -9 ${pid}`);
  const acquired = await contender(`${command} acquire lock`);
  return { ok: /CONTENDED/.test(conflict) && /ACQUIRED/.test(acquired), held, conflict, acquired };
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
  const storage = await createFilesystemServer({ root, token });
  storage.listen(0, "127.0.0.1");
  await once(storage, "listening");
  const manifest = pathToFileURL(join(federationDirectory, "node/mf-manifest.json"));
  const { openFilesystem } = await loadNodeRemote(manifest, "filesystem");
  const guests = [];
  const guest = async () => {
    const vm = await bootNodeMachine(manifest, { cpus: 1, memoryMiB: 256 });
    guests.push(vm);
    await vm.mount("/work", openFilesystem(`http://127.0.0.1:${storage.address().port}`, { token }), { cache });
    return async command => {
      const result = await vm.exec("sh", ["-c", command]);
      if (result.exitCode !== 0) throw new Error(`${command}: ${result.stderr}`);
      return result.stdout;
    };
  };
  return { writer: await guest(), reader: await guest(),
    close: async () => { await Promise.all(guests.map(vm => vm.stop())); storage.close(); } };
}

export async function nativeGuests(root) {
  const { runNativeJob } = await import("../packages/guest/src/native-job.ts");
  const { nodeFs } = await import("../packages/guest/src/filesystem.ts");
  const guests = [];
  const close = async () => {
    for (const { end } of guests) await end();
    await Promise.allSettled(guests.map(({ run }) => run));
  };
  const guest = async () => {
    const marker = "\n__fabric_matrix_done__\n";
    let output = "", input, ready, pending;
    const started = new Promise(resolve => { ready = resolve; });
    const run = runNativeJob("sh", [], { cpus: 1, memoryMiB: 512, exportMounts: [{ fs: nodeFs(root), guest: "/work" }],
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
    await close();
    throw error;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [backend, cache = "timed"] = process.argv.slice(2);
  if (!["wasm", "native"].includes(backend) || !["timed", "none"].includes(cache)) {
    throw new Error("Usage: node scripts/shared-export-matrix.mjs wasm [timed|none] | native");
  }
  const { buildMapwrite } = await import("./build-span.mjs");
  const root = await mkdtemp(join(tmpdir(), "fabric-matrix-"));
  const tools = await mkdtemp(join(tmpdir(), "fabric-matrix-tools-"));
  const guests = backend === "wasm" ? await wasmGuests(root, cache) : await nativeGuests(root);
  try {
    const cells = await runMatrix({ root, writer: guests.writer, reader: guests.reader, mapwrite: buildMapwrite(tools) });
    for (const cell of cells.filter(cell => !cell.ok)) console.log(`${cell.row} ${cell.column}: got ${JSON.stringify(cell.got)}, host ${JSON.stringify(cell.want)}`);
    console.log(`${backend}${backend === "wasm" ? ` cache=${cache}` : ""}\n${matrixTable(cells)}`);
    process.exitCode = cells.every(cell => cell.ok) ? 0 : 1;
  } finally {
    await guests.close();
    await rm(root, { recursive: true, force: true });
    await rm(tools, { recursive: true, force: true });
  }
}
