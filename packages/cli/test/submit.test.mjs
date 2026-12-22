import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { needsFederationBuild } from "../../../test/built-checkout.mjs";
import { pathToFileURL } from "node:url";
import { mainModule } from "../src/build-dir.ts";

const jobId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const portable = ["--preset", "portable", "--no-project", "--"];

async function home(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-submit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function fabric(state, args, descriptors = 3) {
  const child = spawn(process.execPath, [mainModule, ...args], {
    cwd: state, env: { ...process.env, FABRIC_HOME: state }, stdio: ["ignore", ...Array(descriptors - 1).fill("pipe")],
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  // close waits for the output pipes, so a submitter that left a child holding them would never settle.
  return { child, result: once(child, "close").then(([status, signal]) => ({ status, signal, stdout, stderr })) };
}

const call = (state, args, descriptors) => fabric(state, args, descriptors).result;

async function submit(state, args) {
  const result = await call(state, ["submit", ...args]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^[0-9a-f-]+\n$/);
  const id = result.stdout.trim();
  assert.match(id, jobId);
  return id;
}

async function jobs(state) {
  const listed = await call(state, ["ps", "--json"]);
  assert.equal(listed.status, 0, listed.stderr);
  return JSON.parse(listed.stdout);
}

function owner(state, id) {
  const db = new DatabaseSync(join(state, "jobs.sqlite"), { readOnly: true, timeout: 5000 });
  try { return Number(db.prepare("SELECT owner FROM jobs WHERE id=?").get(id).owner); }
  finally { db.close(); }
}

test("oversized fleet arguments are usage errors and leave no recorded job", async t => {
  const state = await home(t);
  const fleet = ["--preset", "fleet", "--no-project"];
  const limit = "private-input".padEnd(65_536, "x");
  const over = limit + "x";
  for (const command of [["run"], ["run", "--dry-run"], ["submit"]]) {
    const result = await call(state, [...command, ...fleet, "--root", "unavailable.tar",
      "--", "sh", "-c", "true", "p", "a", "b", "c", over]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Argument 7.*65537.*65536.*--input FILE and read \/fabric\/inputs\/NAME/);
    assert.doesNotMatch(result.stderr, /private-input/);
  }
  const executable = await call(state, ["run", ...fleet, "--", over]);
  assert.equal(executable.status, 2);
  assert.match(executable.stderr, /Executable path.*65537.*65536/);
  assert.doesNotMatch(executable.stderr, /private-input|--stdin|--input/);
  assert.deepEqual(await jobs(state), []);

  for (const [flags, value] of [[fleet, limit], [["--no-project", "--local"], over], [["--no-project", "--distributed"], over]]) {
    const plan = await call(state, ["run", "--dry-run", ...flags, "--", "true", value]);
    assert.equal(plan.status, 0, plan.stderr);
  }
});

test("submit prints the registered job and wait returns its guest exit", { skip: needsFederationBuild }, async t => {
  const state = await home(t);
  const secret = "submit-secret-" + randomUUID();
  const passed = await submit(state, ["--preset", "portable", "--no-project", "--env", `TOKEN=${secret}`, "--", "sh", "-c", 'echo "out $TOKEN"']);
  const failed = await submit(state, [...portable, "sh", "-c", "echo bad >&2; exit 3"]);

  const success = await call(state, ["wait", passed]);
  assert.equal(success.status, 0, success.stderr);
  assert.equal(success.stdout, "");
  assert.equal((await call(state, ["logs", passed])).stdout, `out ${secret}\n`);

  const failure = await call(state, ["wait", failed.slice(0, 12)]);
  assert.equal(failure.status, 3);
  assert.match(failure.stderr, new RegExp(`job ${failed} exited 3`));
  const json = await call(state, ["wait", "--json", failed]);
  assert.equal(json.status, 3);
  assert.deepEqual((({ id, state, exitCode }) => ({ id, state, exitCode }))(JSON.parse(json.stdout)), { id: failed, state: "failed", exitCode: 3 });

  // History keeps the program name, not the arguments or environment.
  const db = new DatabaseSync(join(state, "jobs.sqlite"), { readOnly: true });
  t.after(() => db.close());
  const details = db.prepare("SELECT details FROM jobs").all().map(row => row.details).join("\n");
  assert.ok(!details.includes(secret) && !details.includes("echo"));
  assert.deepEqual((await jobs(state)).map(job => job.id).sort(), [passed, failed].sort());
});

test("concurrent submissions each print the job their own run registered", { skip: needsFederationBuild }, async t => {
  const state = await home(t);
  const labels = ["alpha", "bravo", "charlie", "delta"];
  const ids = await Promise.all(labels.map(label => submit(state, [...portable, "echo", label])));
  assert.equal(new Set(ids).size, labels.length);
  for (const [index, id] of ids.entries()) {
    assert.equal((await call(state, ["wait", id])).status, 0);
    assert.equal((await call(state, ["logs", id])).stdout, labels[index] + "\n");
  }
  assert.equal((await jobs(state)).length, labels.length);
});

test("wait fails without a guest exit when the job is cancelled, refused or its owner is lost", { skip: needsFederationBuild }, async t => {
  const state = await home(t);
  const cancelled = await submit(state, [...portable, "sleep", "600"]);
  assert.equal((await call(state, ["cancel", cancelled])).status, 0);
  const cancel = await call(state, ["wait", "--json", cancelled]);
  assert.equal(cancel.status, 125);
  const record = JSON.parse(cancel.stdout);
  assert.equal(record.state, "cancelled");
  assert.equal(record.exitCode, undefined);

  const lost = await submit(state, [...portable, "sleep", "600"]);
  process.kill(owner(state, lost), "SIGKILL");
  const unknown = await call(state, ["wait", lost]);
  assert.equal(unknown.status, 125);
  assert.match(unknown.stderr, new RegExp(`job ${lost} unknown without a guest exit status.*Check for side effects before retrying`));

  // No provider is running for this home, so the fleet refuses the job once and nothing replays it.
  const refused = await submit(state, ["--on", "no-such-provider", "--no-project", "--", "true"]);
  const refusal = await call(state, ["wait", refused]);
  assert.equal(refusal.status, 125);
  assert.match(refusal.stderr, new RegExp(`job ${refused} refused without a guest exit status`));
  assert.deepEqual((await jobs(state)).map(job => [job.id, job.state]).sort(),
    [[cancelled, "cancelled"], [lost, "unknown"], [refused, "refused"]].sort());
});

test("stopping wait leaves the job running", { skip: needsFederationBuild }, async t => {
  const state = await home(t);
  const id = await submit(state, [...portable, "sleep", "600"]);
  const waiting = fabric(state, ["wait", id]);
  await once(waiting.child, "spawn");
  waiting.child.kill("SIGINT");
  const stopped = await waiting.result;
  assert.ok(stopped.status === 130 || stopped.signal === "SIGINT", JSON.stringify(stopped));
  const [job] = await jobs(state);
  assert.equal(job.finished, undefined);
  process.kill(owner(state, id), 0);
  assert.equal((await call(state, ["cancel", id])).status, 0);
  assert.equal((await call(state, ["wait", id])).status, 125);
});

test("a submission that fails preflight starts no job", async t => {
  const state = await home(t);
  for (const [args, message, descriptors] of [
    [["--cpus", "0", "--no-project", "true"], /--cpus needs a whole number/],
    [["--stdin", "--no-project", "true"], /no terminal/],
    [["--report-fd", "3", "--no-project", "true"], /no terminal/, 4],
    [["--report-fd", "2", "--no-project", "true"], /--report-fd needs an open descriptor of 3 or higher/],
    [["--dry-run", "--no-project", "true"], /fabric run --dry-run/],
    [["--project", join(state, "missing"), "true"], /missing/],
    [["--", "true"], /--project .*--no-project/],
    [["--env-name", "ghost", "--", "true"], /No environment named ghost/],
    [["--env-name", "ghost", "true"], /fabric submit --env-name NAME --/],
  ]) {
    const result = await call(state, ["submit", ...args], descriptors);
    assert.notEqual(result.status, 0, args.join(" "));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, message);
  }
  assert.deepEqual(await jobs(state), []);
  assert.equal((await call(state, ["wait", randomUUID()])).status, 2);
  assert.match((await call(state, ["wait", "last"])).stderr, /ID fabric submit printed/);
});

test("submit reports a run that closes its channel before it registers a job", async t => {
  const state = await home(t);
  await mkdir(join(state, "jobs.sqlite"));
  const result = await call(state, ["submit", ...portable, "true"]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /exited \(1\) before it registered a job/);
});

test("submit names a job that starts unrecorded and says how it ended when no record was made", async t => {
  const state = await home(t);
  using holder = new DatabaseSync(join(state, "jobs.sqlite"));
  holder.exec("BEGIN EXCLUSIVE");
  const args = ["submit", "--on", "no-such-provider", "--no-project", "--", "true"];
  const { child, result } = fabric(state, args);
  const [first] = await once(child.stderr, "data");
  const id = /^fabric: job ([0-9a-f-]{36}) is starting\. The job history is busy/.exec(first)?.[1];
  assert.match(id, jobId);
  // A signal to the run itself ends its wait for the history.
  process.kill(Number(execFileSync("pgrep", ["-P", String(child.pid)], { encoding: "utf8" })), "SIGTERM");
  const { status, stdout, stderr } = await result;
  assert.equal(status, 0, stderr);
  assert.equal(stdout, id + "\n");
  assert.match(stderr, new RegExp(`job ${id} ended (refused|cancelled)\\..*The history has no record of it`));
  holder.exec("ROLLBACK");

  holder.exec("BEGIN EXCLUSIVE");
  const recorded = fabric(state, args);
  await once(recorded.child.stderr, "data");
  holder.exec("ROLLBACK");
  const later = await recorded.result;
  assert.equal(later.status, 0, later.stderr);
  assert.doesNotMatch(later.stderr, /no record/);
  assert.deepEqual((await jobs(state)).map(job => job.id), [later.stdout.trim()]);
});

const tracker = `
import { history } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "../src/jobs.ts")).href)};
const store = await history();
try {
  for (const workload of ["first", "second"]) {
    await store.track({ program: "probe", placement: "local", reason: "test", workload }, new AbortController().signal,
      async job => { job.exited(0); return 0; });
  }
} finally { store[Symbol.dispose](); }
`;

async function trackInChild(state, token, disconnect = false) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", tracker], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    env: { ...process.env, FABRIC_HOME: state, ...(token && { FABRIC_SUBMIT_TOKEN: token }) },
  });
  const messages = [];
  child.on("message", message => messages.push(message));
  // A child whose channel the parent closed can exit without a close event.
  const exited = once(child, "exit");
  if (disconnect) child.disconnect();
  const [status] = await exited;
  assert.equal(status, 0);
  const recorded = await jobs(state);
  return { messages, recorded: recorded.filter(job => job.program === "probe").reverse() };
}

test("only a submitted process acknowledges registration, once, and a closed channel leaves its job running", async t => {
  const token = randomUUID();
  const submitted = await trackInChild(await home(t), token);
  assert.deepEqual(submitted.messages, [{ type: "fabric-submit-registered", token, id: submitted.recorded[0].id }]);

  const forked = await trackInChild(await home(t));
  assert.deepEqual(forked.messages, []);

  const orphaned = await trackInChild(await home(t), token, true);
  assert.deepEqual(orphaned.messages, []);
  assert.deepEqual(orphaned.recorded.map(job => job.state), ["succeeded", "succeeded"]);
});
