// A stand-in `docker` executable for the image build tests, plus the helpers they share. The fake keeps its whole
// state in one temporary directory: every call's argv in calls/, every live container in containers/, and a small
// simulated container filesystem, so a test can tell what the exported archive would hold.
//
// Assumed Docker behaviour, which the build's contract fixes:
//   image inspect / info / pull          answered from config.image
//   run --detach ... --name N ...        creates container N and prints an ID
//   exec [flags] N ARGV...               runs ARGV in N (flags: --interactive, --user, --workdir, --env)
//   cp -- DIR/. N:DEST                   copies DIR's files into N at DEST
//   kill N / export N / rm --force N     stop, tar on stdout, delete
// `exec` of a package manager the container lacks exits 127 as the OCI runtime does, and a probe (which, command -v,
// test -x, ls, or a shell using one) prints the bare name of the first present manager it mentions.
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tarModule = new URL("../../../../test/root-tar.mjs", import.meta.url).href;
export const hostPlatform = `linux/${process.arch === "x64" ? "amd64" : process.arch}`;
export const managers = ["apt-get", "apk", "dnf", "microdnf", "yum", "zypper"];

const defaults = {
  image: { revision: "c", user: "runner", cwd: "/home/runner", env: ["PATH=/usr/local/bin:/usr/bin:/bin", "IMAGE_FLAG=1"],
    entrypoint: ["/entry"], cmd: ["--serve"], missing: false },
  binaries: ["apt-get"],
  rules: [],
  export: "ok",
};

const script = directory => `#!${process.execPath}
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { tar } from ${JSON.stringify(tarModule)};
const directory = ${JSON.stringify(directory)};
const args = process.argv.slice(2);
const config = JSON.parse(readFileSync(join(directory, "config.json"), "utf8"));
const host = ${JSON.stringify(hostPlatform)};
const seq = (() => {
  for (let n = 1;; n++) {
    const name = String(n).padStart(6, "0");
    try { closeSync(openSync(join(directory, "calls", name), "wx")); return name; } catch (error) { if (error.code !== "EEXIST") throw error; }
  }
})();
const entry = { seq, pid: process.pid, args };
const save = () => { const file = join(directory, "calls", seq); writeFileSync(file + ".partial", JSON.stringify(entry)); renameSync(file + ".partial", file + ".json"); };
save();
const fail = (message, code = 1) => { console.error(message); process.exit(code); };
const containerFile = name => join(directory, "containers", name + ".json");
const load = name => { if (!existsSync(containerFile(name))) fail("Error response from daemon: No such container: " + name); return JSON.parse(readFileSync(containerFile(name), "utf8")); };
const store = (name, state) => writeFileSync(containerFile(name), JSON.stringify(state));
const hang = () => { writeFileSync(join(directory, "waiting-" + seq), ""); setInterval(() => {}, 1000); };
const managerNames = ${JSON.stringify(managers)};
const { image } = config;
switch (args[0]) {
  case "image": {
    if (image.missing && !existsSync(join(directory, "pulled"))) fail("Error response from daemon: No such image: " + args.at(-1));
    const platform = args.includes("--platform") ? args[args.indexOf("--platform") + 1] : (image.defaultPlatform ?? host);
    console.log(JSON.stringify([{ Id: "sha256:" + image.revision.repeat(64), Os: "linux", Architecture: platform.slice(6),
      Config: { User: image.user, WorkingDir: image.cwd, Env: image.env, Entrypoint: image.entrypoint, Cmd: image.cmd } }]));
    break;
  }
  case "info": console.log("linux"); break;
  case "pull": writeFileSync(join(directory, "pulled"), ""); break;
  case "run": store(args[args.indexOf("--name") + 1], { files: {}, killed: false }); console.log("fake-container-id"); break;
  case "exec": {
    let at = 1, interactive = false;
    for (; at < args.length && args[at].startsWith("-"); at++) {
      if (args[at] === "--interactive") interactive = true;
      else if (["--user", "--workdir", "--env"].includes(args[at])) at++;
    }
    const name = args[at], argv = args.slice(at + 1), state = load(name);
    entry.exec = { container: name, argv, interactive, probe: false, mentions: [] };
    if (interactive) entry.exec.stdin = readFileSync(0).toString("base64");
    const text = argv.join(" ");
    entry.exec.mentions = managerNames.filter(manager => new RegExp("(^|[\\\\s/'\\"])" + manager + "([\\\\s'\\";|&]|$)").test(text));
    entry.exec.probe = /^(which|command|type|test|\\[|ls|stat|\\/usr\\/bin\\/which)$/.test(argv[0]) || /^(\\/bin\\/)?(ba)?sh$/.test(argv[0]) && /(command -v|which |type |test -x|\\[ -x|ls )/.test(text);
    save();
    const rule = config.rules.find(candidate => candidate.prefix.every((word, index) => argv[index] === word));
    if (rule?.hang) { hang(); break; }
    if (rule) {
      if (rule.stdout) process.stdout.write(rule.stdout);
      if (rule.stderr) process.stderr.write(rule.stderr);
      process.exitCode = rule.exitCode ?? 0;
      break;
    }
    const present = entry.exec.mentions.filter(manager => config.binaries.includes(manager));
    if (entry.exec.probe && entry.exec.mentions.length) {
      // A probe loop names the first manager in its own order, as the shell would.
      present.sort((a, b) => text.indexOf(a) - text.indexOf(b));
      if (present.length) console.log(present[0]);
      process.exitCode = present.length ? 0 : 1;
      break;
    }
    if (managerNames.includes(argv[0]) && !config.binaries.includes(argv[0])) {
      fail('OCI runtime exec failed: exec failed: unable to start container process: exec: "' + argv[0] + '": executable file not found in $PATH', 127);
    }
    if (argv[0] === "mkdir" && argv[1] === "-p") state.files[argv[2].replace(/^\\//, "") + "/"] = "";
    if (argv[0] === "rm" && argv[1] === "-rf") {
      const root = argv[2].replace(/^\\//, "");
      for (const path of Object.keys(state.files)) if (path === root || path.startsWith(root + "/")) delete state.files[path];
    }
    store(name, state);
    break;
  }
  case "cp": {
    const operands = args.slice(1).filter(value => value !== "--" && !value.startsWith("--follow"));
    const [source, target] = operands, colon = target.indexOf(":"), name = target.slice(0, colon), destination = target.slice(colon + 1);
    const state = load(name), root = source.replace(/\\/\\.$/, ""), copied = {};
    const walk = directory => { for (const child of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, child.name);
      if (child.isDirectory()) walk(path);
      else copied[relative(root, path)] = readFileSync(path).toString("base64");
    } };
    walk(root);
    entry.copied = copied;
    entry.copySource = source;
    for (const [path, data] of Object.entries(copied)) state.files[destination.replace(/^\\//, "") + "/" + path] = data;
    store(name, state);
    save();
    break;
  }
  case "kill": { const state = load(args.at(-1)); state.killed = true; store(args.at(-1), state); break; }
  case "export": {
    const state = load(args.at(-1));
    if (config.export === "fail") { writeFileSync(1, "partial"); fail("export failed: no space left on device"); }
    if (config.export === "hang") { writeFileSync(1, "partial"); hang(); break; }
    const files = Object.entries(state.files).filter(([path]) => !path.endsWith("/"))
      .map(([path, data]) => ({ path, data: Buffer.from(data, "base64") }));
    writeFileSync(1, tar([{ path: "etc/os-release", data: "fake\\n" }, { path: "usr/bin/tool", data: "#!/bin/sh\\n", mode: 0o755 }, ...files]));
    break;
  }
  case "rm": {
    const name = args.at(-1);
    load(name);
    rmSync(containerFile(name));
    break;
  }
  default: fail("unexpected Docker arguments " + args, 125);
}
`;

/** Creates the fake and its private directories. Call `use()` to put it on this process's PATH for SDK tests. */
export async function fakeDocker(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-image-build-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, "bin"), home = join(directory, "home"), outDir = join(directory, "out");
  const state = join(directory, "state");
  for (const path of [bin, home, outDir, join(state, "calls"), join(state, "containers")]) await mkdir(path, { recursive: true });
  const config = { ...defaults, ...overrides, image: { ...defaults.image, ...overrides.image } };
  const configure = async patch => {
    Object.assign(config, patch, patch.image && { image: { ...config.image, ...patch.image } });
    await writeFile(join(state, "config.json"), JSON.stringify(config));
  };
  await configure({});
  await writeFile(join(bin, "docker"), script(state), { mode: 0o700 });

  const calls = async () => Promise.all((await readdir(join(state, "calls"))).filter(name => name.endsWith(".json")).sort()
    .map(async name => JSON.parse(await readFile(join(state, "calls", name), "utf8"))));
  const verbs = async () => (await calls()).map(call => call.args[0]);
  const containers = () => readdirSync(join(state, "containers")).map(name => name.replace(/\.json$/, ""));
  const waiting = () => readdirSync(state).some(name => name.startsWith("waiting-"));
  const env = { PATH: `${bin}:${process.env.PATH}`, FABRIC_HOME: home };
  const use = () => {
    const saved = { PATH: process.env.PATH, FABRIC_HOME: process.env.FABRIC_HOME };
    Object.assign(process.env, env);
    t.after(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
  };
  /** Wait until a call is parked in a hang rule. `settled.done` flags a build that ended before reaching it. */
  const parked = async settled => {
    while (!waiting()) {
      t.signal.throwIfAborted();
      if (settled.done) throw new Error("The build finished before it reached the parked docker call.");
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  return { directory, bin, home, outDir, out: join(outDir, "image.tar"), env, configure, calls, verbs, containers, waiting, parked, use,
    staging: join(home, "staging", "image-build") };
}

/** A one-line description of each docker call: `exec <argv>` for exec, otherwise the verb. Probes and image lookups are tagged. */
export const shape = calls => calls.map(call => call.exec
  ? `${call.exec.probe ? "probe" : "exec"} ${call.exec.argv.join(" ")}`
  : call.args[0]);

/** The calls that matter for ordering: no image inspection, info or pull. */
export const buildCalls = calls => calls.filter(call => !["image", "info", "pull"].includes(call.args[0]));

/** A Git repository with the given tracked files, one untracked file and one ignored file. Inherited GIT_* variables are dropped. */
export async function gitRepository(t, parent) {
  const directory = await mkdtemp(join(parent ?? tmpdir(), "fabric-image-repo-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd: directory, env, stdio: "pipe" });
  git("init", "--quiet");
  await mkdir(join(directory, "src", "sub"), { recursive: true });
  await writeFile(join(directory, ".gitignore"), "*.log\n");
  await writeFile(join(directory, "src", "a.txt"), "alpha\n");
  await writeFile(join(directory, "src", "sub", "b.txt"), "beta\n");
  git("add", "--all");
  git("commit", "--quiet", "--message", "fixture");
  await writeFile(join(directory, "src", "untracked.txt"), "untracked\n");
  await writeFile(join(directory, "build.log"), "ignored\n");
  return directory;
}

/** The tracked files of gitRepository. */
export const trackedFiles = [".gitignore", "src/a.txt", "src/sub/b.txt"];

/** Entry names in a tar, following pax path records. Enough for the archives the fake exports. */
export function tarNames(archive) {
  const names = [];
  let pending;
  for (let offset = 0; offset + 512 <= archive.length;) {
    const block = archive.subarray(offset, offset + 512);
    if (block.every(byte => byte === 0)) break;
    const name = block.toString("latin1", 0, 100).replace(/\0.*$/s, "");
    const size = Number.parseInt(block.toString("latin1", 124, 136).replace(/\0.*$/s, "").trim() || "0", 8);
    const type = String.fromCharCode(block[156]);
    const data = archive.subarray(offset + 512, offset + 512 + size);
    if (type === "x") {
      const record = /\d+ path=([^\n]*)\n/.exec(data.toString("utf8"));
      pending = record?.[1];
    } else {
      names.push(pending ?? name);
      pending = undefined;
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}
