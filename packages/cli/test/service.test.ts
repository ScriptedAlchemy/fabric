import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { mainModule as bin } from "../src/build-dir.ts";
import {
  groupsMissingFrom, groupsThatMatter,
  installService, launchdPlist, parseServiceInstall, providerArgs, readServiceRecord, serviceLayout,
  restartService, serviceLogText, serviceStatus, systemdUnit, uninstallService,
  serviceFile, servicePath, startProblem,
} from "../src/service.ts";
import type { CommandResult, CommandRunner, ServiceRecord } from "../src/service.ts";

const root = mkdtempSync(join(tmpdir(), "fabric-service-"));
test.after(() => rmSync(root, { recursive: true, force: true }));

// These tests are about the unit, the plist and the service manager. The start check has its own tests below.
const ready = async () => undefined;

const record: ServiceRecord = {
  schema: 1,
  command: "join",
  args: ["--invite-file", "lab.invite", "--name", "beta", "--listen", "127.0.0.1:9", "--max-jobs", "2"],
  home: "/var/fabric",
  cwd: "/work",
  execPath: "/usr/bin/node",
  cli: "/opt/fabric/dist/cli/main.mjs",
  logPath: "/var/log/fabric/service.log",
};

function callsOf(linger = "Linger=no\n", bootout = 0): { calls: { file: string; args: string[] }[]; run: CommandRunner } {
  const calls: { file: string; args: string[] }[] = [];
  const run: CommandRunner = async (file, args) => {
    calls.push({ file, args: [...args] });
    if (file === "loginctl") return { code: 0, stdout: linger, stderr: "" };
    if (file === "systemctl" && args.includes("--property=LoadState") && !calls.some(call => call.args.includes("enable"))) {
      return { code: 0, stdout: "not-found\n", stderr: "" };
    }
    if (file === "launchctl" && args[0] === "print") return { code: 113, stdout: "", stderr: "Unknown service" };
    if (file === "systemctl" && args[1] === "show") return { code: 0, stdout: "loaded\n", stderr: "" };
    if (file === "launchctl" && args[0] === "bootout" && bootout !== 0) {
      return { code: bootout, stdout: "", stderr: "Boot-out failed: 3: No such process\n" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return { calls, run };
}

function linux(name: string) {
  const layout = serviceLayout({ platform: "linux", homeDirectory: join(root, name), uid: 1000 });
  if (layout.platform !== "linux") throw new Error("expected a Linux layout");
  return layout;
}

function darwin(name: string) {
  const layout = serviceLayout({ platform: "darwin", homeDirectory: join(root, name), uid: 501 });
  if (layout.platform !== "darwin") throw new Error("expected a macOS layout");
  return layout;
}

test("a Mac provider gets automatic resource sizing unless the owner sets a limit", () => {
  const options = ["--name", "beta", "--listen", "127.0.0.1:9", "--allow-guest-network"];
  for (const command of ["up", "join"] as const) {
    const installation = parseServiceInstall([command, ...options]);
    const plist = launchdPlist({ ...record, ...installation }, "/var/record.json");
    assert.doesNotMatch(plist, /--(?:max-jobs|max-runtime|memory-budget-mib|memory-floor-mib|work-disk-mib)|FABRIC_WORK_DISK_MIB/);
    assert.deepEqual(providerArgs(installation, true), options);
  }
});

test("service paths follow the platform", () => {
  const unit = serviceLayout({ platform: "linux", homeDirectory: "/home/user", uid: 1000 });
  assert.equal(unit.platform, "linux");
  assert.equal(unit.unitPath, "/home/user/.config/systemd/user/fabric.service");
  assert.equal(unit.recordPath, "/home/user/.config/fabric/service.json");
  const agent = serviceLayout({ platform: "darwin", homeDirectory: "/Users/user", uid: 501 });
  assert.equal(agent.platform, "darwin");
  assert.equal(agent.plistPath, "/Users/user/Library/LaunchAgents/fabric.plist");
  assert.throws(() => serviceLayout({ platform: "win32", homeDirectory: "/home/user", uid: 1 }), /systemd|launch agents/);
});

test("a systemd user unit runs this node and CLI and restarts on failure", () => {
  const unit = systemdUnit(record, "/var/fabric-service.json");
  assert.equal(unit, `[Unit]
Description=Fabric provider

[Service]
Type=simple
Environment="FABRIC_HOME=/var/fabric"
WorkingDirectory=/work
ExecStart="/usr/bin/node" "/opt/fabric/dist/cli/main.mjs" "service" "run" "--record" "/var/fabric-service.json"
Restart=on-failure
RestartSec=5
StandardOutput=append:/var/log/fabric/service.log
StandardError=append:/var/log/fabric/service.log

[Install]
WantedBy=default.target
`);
  assert.equal(unit.includes("lab.invite"), false);
  const spaced = systemdUnit({
    ...record, execPath: "/opt/My Node/bin/node", home: "/var/fabric home", logPath: "/var/log/fabric service.log",
  }, "/var/fabric service.json");
  assert.match(spaced, /ExecStart="\/opt\/My Node\/bin\/node"/);
  assert.match(spaced, /Environment="FABRIC_HOME=\/var\/fabric home"/);
  assert.match(spaced, /--record" "\/var\/fabric service.json"/);
  assert.match(spaced, /StandardOutput=append:\/var\/log\/fabric service.log/);
  const special = systemdUnit({ ...record, cwd: "/srv/50%/$HOME", execPath: "/opt/$node%/node" }, "/var/fabric-service.json");
  assert.match(special, /^WorkingDirectory=\/srv\/50%%\/\$HOME$/m);
  assert.match(special, /^ExecStart="\/opt\/\$\$node%%\/node" /m);
  assert.throws(() => systemdUnit({ ...record, cwd: "work" }, "/var/fabric-service.json"), /absolute path/);
});

test("a launchd agent loads at login and stays running", () => {
  const quoted = launchdPlist({ ...record, execPath: "/opt/node & co/bin/node", logPath: "/var/log/a<b.log" }, "/var/record.json");
  assert.match(quoted, /<key>RunAtLoad<\/key>\n {2}<true\/>/);
  assert.match(quoted, /<key>KeepAlive<\/key>\n {2}<true\/>/);
  assert.match(quoted, /<string>\/opt\/node &amp; co\/bin\/node<\/string>/);
  assert.match(quoted, /<string>\/var\/log\/a&lt;b.log<\/string>/);
  assert.equal(quoted.includes("lab.invite"), false);
  const program = quoted.slice(quoted.indexOf("<key>ProgramArguments</key>"), quoted.indexOf("<key>EnvironmentVariables</key>"));
  const argv = [...program.matchAll(/<string>([^<]*)<\/string>/g)].map(match => match[1]);
  assert.deepEqual(argv, [
    "/opt/node &amp; co/bin/node", "/opt/fabric/dist/cli/main.mjs", "service", "run", "--record", "/var/record.json",
  ]);
  assert.equal(argv.length, 6);
  assert.match(quoted, /<key>FABRIC_HOME<\/key>\n {4}<string>\/var\/fabric<\/string>/);
});

test("an installed service finds the Node that runs it on PATH", () => {
  assert.equal(servicePath("/opt/node/bin/node", "/usr/bin:/bin"), "/opt/node/bin:/usr/bin:/bin");
  assert.equal(servicePath("/opt/node/bin/node", "/usr/bin:/opt/node/bin:/bin"), "/opt/node/bin:/usr/bin:/bin");
  assert.equal(servicePath("/opt/node/bin/node", ""), "/opt/node/bin");
});

test("a saved join drops the invite and keeps the other flags", () => {
  const args = [
    "--name", "beta", "--listen", "127.0.0.1:9", "--max-jobs", "2", "--memory-floor-mib", "256",
    "--memory-budget-mib", "512", "--no-announce", "--allow-guest-network", "--workspace", "beta=/work", "--invite-file", "lab.invite",
  ];
  assert.deepEqual(providerArgs({ command: "join", args }, false), args);
  assert.deepEqual(providerArgs({ command: "join", args }, true), args.slice(0, -2));
  assert.deepEqual(providerArgs({ command: "join", args: ["--invite-file=/tmp/lab.invite", "--name", "beta"] }, true), ["--name", "beta"]);
  assert.deepEqual(providerArgs({ command: "up", args: ["--fabric-name", "lab", "--invite-file", "nope"] }, true), ["--fabric-name", "lab", "--invite-file", "nope"]);
  assert.deepEqual(parseServiceInstall(["join", ...args]).args, args);
  assert.deepEqual(parseServiceInstall(["up", "--allow-guest-network"]).args, ["--allow-guest-network"]);
  assert.throws(() => parseServiceInstall(["up", "--invite-file", "lab.invite"]), /invite/);
  assert.throws(() => parseServiceInstall(["join", "--fabric-name", "lab"]), /invite/);
  assert.throws(() => parseServiceInstall(["up", "--not-a-flag"]), /Unknown option|--not-a-flag/);
  assert.throws(() => parseServiceInstall(["share"]), /needs up or join/);
});

test("install enables a systemd user service without calling the host service manager", async () => {
  const paths = linux("install");
  const { calls, run } = callsOf();
  const providerFlags = ["--invite-file", "lab.invite", "--name", "beta", "--listen", "127.0.0.1:9", "--max-jobs", "2",
    "--memory-floor-mib", "128", "--max-runtime", "25h", "--allow-guest-network"];
  const message = await installService(["join", ...providerFlags], {
    run, paths, fabricHome: "/var/fabric", cwd: "/work", execPath: "/usr/bin/node", missingGroups: async () => [], startProblem: ready,
  });
  assert.match(message, /systemctl --user enable --now/);
  assert.match(message, /loginctl enable-linger/);
  assert.match(message, /FABRIC_HOME \/var\/fabric/);
  assert.deepEqual(calls.map(call => [call.file, call.args]), [
    ["systemctl", ["--user", "show", "--property=Version", "--value"]],
    ["systemctl", ["--user", "show", "fabric.service", "--property=LoadState", "--value"]],
    ["systemctl", ["--user", "daemon-reload"]],
    ["systemctl", ["--user", "enable", "--now", "fabric.service"]],
    ["systemctl", ["--user", "show", "fabric.service", "--property=LoadState", "--value"]],
    ["loginctl", ["show-user", "1000", "--property=Linger"]],
  ]);
  const unit = readFileSync(paths.unitPath, "utf8");
  assert.match(unit, /Restart=on-failure/);
  assert.equal(unit.includes("lab.invite"), false);
  const saved = JSON.parse(readFileSync(paths.recordPath, "utf8"));
  assert.equal(saved.home, "/var/fabric");
  assert.equal(saved.cli, bin);
  assert.ok(unit.includes(JSON.stringify(bin)), unit);
  assert.deepEqual(saved.args, providerFlags);
  assert.equal(statSync(paths.recordPath).mode & 0o777, 0o600);
  const again = callsOf("Linger=yes\n");
  const quiet = await installService(["up", "--fabric-name", "lab"], {
    run: again.run, paths, fabricHome: "/var/fabric", cwd: "/work", execPath: "/usr/bin/node", missingGroups: async () => [], startProblem: ready,
  });
  assert.equal(quiet.includes("loginctl enable-linger"), false);
  assert.deepEqual(again.calls.filter(call => call.file === "systemctl").map(call => call.args[1]), ["daemon-reload", "enable", "restart", "show"]);
});

test("one guest killed for memory cannot stop the others, on new and already installed systemd services", async () => {
  const paths = linux("oom");
  const deps = { paths, fabricHome: join(paths.homeDirectory, "home"), cwd: "/work", execPath: "/usr/bin/node", missingGroups: async () => [], startProblem: ready };
  const directory = `${paths.unitPath}.d`, policy = join(directory, "10-fabric-oom.conf");
  await installService(["up", "--fabric-name", "lab"], { ...deps, run: callsOf().run });
  assert.equal(readFileSync(policy, "utf8"), "[Service]\nOOMPolicy=continue\n");
  const unit = readFileSync(paths.unitPath, "utf8");
  assert.equal(unit, systemdUnit(await readServiceRecord(paths.recordPath), paths.recordPath));
  assert.doesNotMatch(unit, /OOMPolicy/, "an earlier build refuses a unit file it would not write itself");

  // A service from an earlier build has no drop-in, and its owner may have others.
  rmSync(policy);
  writeFileSync(join(directory, "owner.conf"), "[Service]\n");
  const restarted = callsOf();
  await restartService({ ...deps, run: restarted.run });
  assert.match(readFileSync(policy, "utf8"), /OOMPolicy=continue/);
  assert.equal(restarted.calls[0]?.args.at(-1), "daemon-reload");
  assert.equal(readFileSync(paths.unitPath, "utf8"), unit);
  await uninstallService({ ...deps, run: callsOf().run });
  assert.equal(existsSync(policy), false);
  assert.equal(existsSync(join(directory, "owner.conf")), true);
});

test("install loads a launchd agent without calling the host service manager", async () => {
  const paths = darwin("agent");
  const installed = callsOf("Linger=no\n", 3);
  const message = await installService(["up", "--fabric-name", "lab", "--name", "alpha"], {
    run: installed.run, paths, fabricHome: "/var/fabric", cwd: "/work", execPath: "/usr/bin/node", missingGroups: async () => [], startProblem: ready,
  });
  assert.match(message, /launchctl bootstrap gui\/501/);
  assert.equal(message.includes("enable-linger"), false);
  assert.deepEqual(installed.calls.map(call => [call.file, ...call.args]), [
    ["launchctl", "print-disabled", "gui/501"],
    ["launchctl", "print", "gui/501/fabric"],
    ["launchctl", "bootstrap", "gui/501", paths.plistPath],
  ]);
  const plist = readFileSync(paths.plistPath, "utf8");
  assert.match(plist, /<key>KeepAlive<\/key>/);
  assert.match(plist, /<key>RunAtLoad<\/key>/);
  assert.match(plist, /<key>ProcessType<\/key>\n {2}<string>Interactive<\/string>/, "launchd throttles a job that names no type");
  const removed = callsOf();
  assert.equal(await uninstallService({ run: removed.run, paths }), "Removed the Fabric service.");
  assert.deepEqual(removed.calls, [{ file: "launchctl", args: ["bootout", `gui/501`, paths.plistPath] }]);
  assert.throws(() => statSync(paths.plistPath));
  assert.throws(() => statSync(paths.recordPath));
});

test("install fails when systemd refuses the unit", async () => {
  const paths = linux("refused");
  const run: CommandRunner = async (file, args) => file === "systemctl" && args[1] === "show"
    ? { code: 0, stdout: args.includes("--property=LoadState") && existsSync(paths.unitPath) ? "bad-setting\n" : "not-found\n", stderr: "" }
    : { code: 0, stdout: file === "systemctl" && args.includes("status") ? "Loaded: bad-setting\n" : "", stderr: "" };
  await assert.rejects(installService(["up"], {
    run, paths, fabricHome: "/var/fabric", cwd: "/work", execPath: "/usr/bin/node", missingGroups: async () => [], startProblem: ready,
  }), /systemd did not load fabric.service[\s\S]*bad-setting/);
});

test("fresh setup refuses an uncertain service lookup before writing either service file", async () => {
  for (const paths of [linux("uncertain"), darwin("uncertain")]) {
    const calls: string[] = [];
    const run: CommandRunner = async (file, args) => {
      calls.push([file, ...args].join(" "));
      return calls.length === 1 ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "lookup denied" };
    };
    await assert.rejects(installService(["up"], {
      fresh: true, paths, run, startProblem: ready, fabricHome: paths.homeDirectory,
    }), /Could not check.*lookup denied/);
    assert.equal(calls.length, 2);
    assert.throws(() => statSync(paths.recordPath), { code: "ENOENT" });
    assert.throws(() => statSync(paths.platform === "darwin" ? paths.plistPath : paths.unitPath), { code: "ENOENT" });
  }
});

test("explicit service commands leave unrelated definitions and a different Fabric home intact", async () => {
  for (const paths of [linux("preserve"), darwin("preserve")]) {
    const { calls, run } = callsOf();
    const deps = { paths, run, startProblem: ready, fabricHome: paths.homeDirectory, missingGroups: async () => [] };
    await installService(["up"], deps);
    const file = paths.platform === "linux" ? paths.unitPath : paths.plistPath;
    const saved = readFileSync(paths.recordPath);
    calls.length = 0;
    await assert.rejects(installService(["up"], { ...deps, fabricHome: join(paths.homeDirectory, "other") }), /installed service uses FABRIC_HOME/);
    writeFileSync(file, "another service");
    await assert.rejects(installService(["up"], deps), /differs from the recorded Fabric service/);
    await assert.rejects(uninstallService(deps), /differs from the recorded Fabric service/);
    assert.equal(readFileSync(file, "utf8"), "another service");
    assert.deepEqual(readFileSync(paths.recordPath), saved);
    assert.deepEqual(calls, []);
  }
});

test("a matching explicit install restores a missing unit without rewriting its service record", async () => {
  const paths = linux("repair");
  const deps = { paths, startProblem: ready, fabricHome: paths.homeDirectory, missingGroups: async () => [] };
  const args = ["up", "--name", "alpha"];
  await installService(args, { ...deps, run: callsOf().run });
  const original = readFileSync(paths.unitPath);
  const saved = JSON.stringify(await readServiceRecord(paths.recordPath));
  writeFileSync(paths.recordPath, saved);
  rmSync(paths.unitPath);
  const { run, calls } = callsOf();
  await assert.rejects(installService(["up", "--name", "other"], { ...deps, run }), /same installation and settings/);
  assert.equal(calls.length, 0);
  await installService(args, { ...deps, run });
  assert.deepEqual(readFileSync(paths.unitPath), original);
  assert.equal(readFileSync(paths.recordPath, "utf8"), saved);
  assert.equal(calls.some(call => call.args.includes("restart")), false);
});

test("missing service definitions give recovery steps only for the matching cached path", async () => {
  for (const paths of [linux("cached linux"), darwin("cached mac")]) {
    const file = serviceFile(paths);
    const args = ["up", "--name", "alpha"];
    const deps = { paths, startProblem: ready, cwd: "/work/owner's project",
      fabricHome: paths.homeDirectory, missingGroups: async () => [] };
    await installService(args, { ...deps, run: callsOf().run });
    const original = readFileSync(file);
    const saved = readFileSync(paths.recordPath);
    rmSync(file);

    const systemd = paths.platform === "linux";
    const lookup = systemd ? ["systemctl", "--user", "show", "fabric.service", "--property=LoadState", "--property=FragmentPath"]
      : ["launchctl", "print", "gui/501/fabric"];
    const observed: string[][] = [];
    let fragment = file;
    const run: CommandRunner = async (manager, argv) => {
      observed.push([manager, ...argv]);
      const stdout = systemd ? `LoadState=loaded\nFragmentPath=${fragment} (deleted)\n` : `state = running\n  path = ${fragment}\n`;
      return { code: 0, stdout, stderr: "" };
    };
    for (const operation of [() => serviceStatus({ ...deps, run }), () => installService(args, { ...deps, run })]) {
      fragment = file;
      await assert.rejects(operation(), (error: Error) => {
        assert.match(error.message, /Verify ownership/);
        assert.match(error.message, systemd ? /daemon-reload.*systemctl --user stop fabric.service/ : /launchctl bootout gui\/501\/fabric/);
        assert.ok(error.message.includes("cd '/work/owner'\\''s project'"));
        assert.match(error.message, /fabric service install 'up' '--name' 'alpha'/);
        return true;
      });
      fragment = file + ".other";
      await assert.rejects(operation(), (error: Error) => {
        assert.match(error.message, /different file/);
        assert.doesNotMatch(error.message, /bootout|systemctl --user stop|service install/);
        return true;
      });
    }
    assert.deepEqual(observed, Array(4).fill(lookup));
    const uncertain: CommandRunner = async () => ({ code: 1, stdout: "", stderr: "manager denied" });
    await assert.rejects(serviceStatus({ ...deps, run: uncertain }), /Could not check/);
    await assert.rejects(installService(args, { ...deps, run: uncertain }), /Could not check/);
    assert.deepEqual(readFileSync(paths.recordPath), saved);
    assert.equal(existsSync(file), false);

    await installService(args, { ...deps, run: callsOf().run });
    assert.deepEqual(readFileSync(file), original);
    assert.deepEqual(readFileSync(paths.recordPath), saved);
  }
});

test("a failed activation keeps the saved service intact and explains how to finish setup without replacing it", async () => {
  for (const paths of [linux("activation"), darwin("activation")]) {
    const calls: string[] = [];
    const run: CommandRunner = async (file, args) => {
      calls.push([file, ...args].join(" "));
      if (args.includes("--property=LoadState")) return { code: 0, stdout: "not-found\n", stderr: "" };
      if (args[0] === "print") return { code: 113, stdout: "", stderr: "unknown service" };
      if (args.includes("enable") || args.includes("bootstrap")) return { code: 1, stdout: "", stderr: "activation failed" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const deps = { paths, run, fresh: true, startProblem: ready, fabricHome: paths.homeDirectory };
    await assert.rejects(installService(["up", "--name", "first"], deps), paths.platform === "linux"
      ? /activation failed[\s\S]*files were saved.*fabric service logs[\s\S]*systemctl --user enable/
      : /activation failed[\s\S]*files were saved.*fabric service logs[\s\S]*launchctl bootstrap/);
    const file = paths.platform === "linux" ? paths.unitPath : paths.plistPath;
    const unit = readFileSync(file);
    await assert.rejects(installService(["up", "--name", "second"], deps), { code: "EEXIST" });
    assert.deepEqual((await readServiceRecord(paths.recordPath)).args, ["--name", "first"]);
    assert.deepEqual(readFileSync(file), unit);
    assert.equal(calls.some(call => /restart|bootout|disable --now/.test(call)), false);
    rmSync(file);
    await assert.rejects(serviceStatus(deps), /record.*is missing/);
    rmSync(paths.recordPath);
    writeFileSync(file, "user file");
    await assert.rejects(serviceStatus(deps), /without a Fabric service record/);
    assert.equal(readFileSync(file, "utf8"), "user file");
  }
});

test("invalid provider options cannot replace a working service configuration", async () => {
  const paths = linux("invalid-provider-options");
  const { calls, run } = callsOf("Linger=yes\n");
  const deps = { run, paths, fabricHome: "/var/fabric", cwd: "/work", execPath: "/usr/bin/node",
    missingGroups: async () => [], startProblem: ready };
  await installService(["up", "--name", "working"], deps);
  const saved = readFileSync(paths.recordPath, "utf8");
  const unit = readFileSync(paths.unitPath, "utf8");
  calls.length = 0;
  for (const args of [
    ["--max-runtime", "597h"], ["--max-runtime", "500ms"], ["--max-runtime", "0"],
    ["--max-jobs", "0"], ["--memory-budget-mib", "0"], ["--memory-floor-mib", "-1"], ["--work-disk-mib", "8"], ["--guest-connection-rate", "0"],
    ["--listen", "127.0.0.1:70000"], ["--name", ""], ["--fabric-name", ""],
    ["--workspace", "missing-separator"], ["--workspace", "work=one", "--workspace", "work=two"],
  ]) {
    await assert.rejects(installService(["up", ...args], deps), Error, args.join(" "));
    assert.equal(readFileSync(paths.recordPath, "utf8"), saved);
    assert.equal(readFileSync(paths.unitPath, "utf8"), unit);
    assert.deepEqual(calls, []);
  }
});

test("a missing kvm group is not reported when the service can open /dev/kvm anyway", async () => {
  const calls: string[] = [];
  const reachable = async (file: string, args: readonly string[]) => {
    calls.push([file, ...args].join(" "));
    return { code: 0, stdout: "", stderr: "" };
  };
  assert.deepEqual(await groupsThatMatter(["kvm", "docker"], reachable), ["docker"]);
  assert.match(calls[0]!, /^systemd-run --user --wait .*\/dev\/kvm/);
  assert.deepEqual(await groupsThatMatter(["kvm"], async () => ({ code: 1, stdout: "", stderr: "" })), ["kvm"]);
  assert.deepEqual(await groupsThatMatter(["kvm"], async () => { throw new Error("no systemd-run"); }), ["kvm"]);
  calls.length = 0;
  assert.deepEqual(await groupsThatMatter(["docker"], reachable), ["docker"]);
  assert.equal(calls.length, 0);
});

test("install and status say when the service lacks the user's kvm group", async () => {
  assert.deepEqual(groupsMissingFrom("Name:\tnode\nGroups:\t4 27 1000 \n", [1000, 994, 27], "kvm:x:994:user\nsudo:x:27:user\n"), ["kvm"]);
  assert.deepEqual(groupsMissingFrom("Groups:\t4 994\n", [994], ""), []);
  const paths = linux("groups");
  const { run } = callsOf("Linger=yes\n");
  const message = await installService(["up"], {
    run, paths, fabricHome: "/var/fabric", cwd: "/work", execPath: "/usr/bin/node", startProblem: ready,
    missingGroups: async () => ["kvm"],
  });
  assert.match(message, /lacks your group membership in kvm[\s\S]*native VM[\s\S]*systemctl restart user@1000\.service/);
  const status = await serviceStatus({ paths, run: async () => ({ code: 0, stdout: "active", stderr: "" }), missingGroups: async () => ["kvm"] });
  assert.match(status.stdout, /^active\nThe service lacks your group membership in kvm/);
});

test("uninstall stops the systemd user service and removes its files", async () => {
  const paths = linux("remove");
  const { calls, run } = callsOf("Linger=yes\n");
  await installService(["up", "--name", "alpha"], {
    run, paths, fabricHome: "/var/fabric", cwd: "/work", execPath: "/usr/bin/node", missingGroups: async () => [], startProblem: ready,
  });
  calls.length = 0;
  assert.equal(await uninstallService({ run, paths }), "Removed the Fabric service.");
  assert.deepEqual(calls, [{ file: "systemctl", args: ["--user", "disable", "--now", "fabric.service"] }]);
  assert.throws(() => statSync(paths.unitPath));
  assert.throws(() => statSync(paths.recordPath));
});

test("status and logs read the installed service without a host manager", async () => {
  const paths = linux("logs");
  const { calls, run } = callsOf("Linger=yes\n");
  await assert.rejects(serviceStatus({ run, paths }), /No Fabric service is installed/);
  assert.equal(calls.length, 0);
  await installService(["up", "--name", "alpha"], {
    run, paths, fabricHome: "/var/fabric", cwd: "/work", execPath: "/usr/bin/node", missingGroups: async () => [], startProblem: ready,
  });
  await assert.rejects(serviceLogText({ paths }), /has not written a log yet/);
  const recorded = await readServiceRecord(paths.recordPath);
  writeFileSync(recorded.logPath, "one\ntwo\nthree\nfour\n");
  assert.equal(await serviceLogText({ paths }), "one\ntwo\nthree\nfour\n");
  assert.equal(await serviceLogText({ paths }, 2), "three\nfour\n");
  writeFileSync(recorded.logPath, "only\n");
  assert.equal(await serviceLogText({ paths }, 5), "only\n");
  writeFileSync(recorded.logPath, `${"😀".repeat(128 * 1024)}\nrecent\n`);
  const bounded = await serviceLogText({ paths }, 2);
  assert.match(bounded, /^\[Earlier log text omitted by the 256 KiB limit\]\n/);
  assert.ok(!bounded.includes("\uFFFD"));
  assert.ok(Buffer.byteLength(bounded) <= 256 * 1024 + 64);
  assert.equal(await serviceLogText({ paths }, 1), "recent\n");
  writeFileSync(recorded.logPath, "");
  await assert.rejects(serviceLogText({ paths }), /has not written a log yet/);
  calls.length = 0;
  const status = await serviceStatus({
    paths,
    missingGroups: async () => [],
    run: async (file, args) => {
      calls.push({ file, args: [...args] });
      return { code: 3, stdout: "inactive\n", stderr: "" } satisfies CommandResult;
    },
  });
  assert.equal(status.code, 3);
  assert.equal(status.stdout, "inactive\n");
  assert.deepEqual(calls, [{ file: "systemctl", args: ["--user", "--no-pager", "status", "fabric.service"] }]);
  await assert.rejects(serviceLogText({ paths: linux("empty") }), /has not written a log yet|No Fabric service/);
});

test("service install rejects an unknown flag before any service manager", () => {
  const env = { ...process.env, UNKERNEL_BUILD_DIR: root, FABRIC_NATIVE_IMAGE_DIR: root };
  for (const [args, diagnostic] of [
    [["service"], /fabric service install/],
    [["service", "nope"], /Unknown fabric service command/],
    [["service", "install"], /needs up or join/],
    [["service", "install", "up", "--not-a-flag"], /Unknown option/],
    [["service", "status", "extra"], /takes no arguments/],
    [["service", "logs", "extra"], /takes no arguments/],
    [["service", "uninstall", "extra"], /takes no arguments/],
  ] as const) {
    const result = spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env });
    assert.ifError(result.error);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, diagnostic, args.join(" "));
  }
});

test("an incomplete restore cannot start a service with a replacement identity", async () => {
  const home = mkdtempSync(join(root, "restored-"));
  const built = mkdtempSync(join(root, "built-"));
  writeFileSync(join(built, "mf-manifest.json"), "{}");
  const identity = await providerIdentity(home);
  const file = join(home, "identity.pem");
  const original = readFileSync(file);
  const access = { id: identity.id, credential: "x".repeat(43) };
  const membership = join(home, "membership.json");
  const check = (command: "up" | "join", ...args: string[]) => startProblem(home, built, { command, args });
  assert.match(await check("join") ?? "", /first join needs --invite-file/);
  writeFileSync(membership, JSON.stringify({ schema: 1, access, fabricName: "lab",
    seed: { id: `SHA256:${"a".repeat(64)}`, url: "https://192.0.2.34" } }), { mode: 0o600 });
  assert.equal(await check("join"), undefined);
  assert.match(await check("up") ?? "", /already a member/);
  rmSync(file);
  assert.match(await startProblem(home, built) ?? "", /restore the original owner-only identity/);
  assert.throws(() => statSync(file), { code: "ENOENT" });
  await providerIdentity(home);
  assert.match(await startProblem(home, built) ?? "", /does not match the saved enrollment/);
  writeFileSync(file, original);
  writeFileSync(join(home, "authority.json"), JSON.stringify({ schema: 1, self: access, fabricName: "lab", accepted: [], invites: [] }), { mode: 0o600 });
  assert.match(await startProblem(home, built) ?? "", /Both seed and member/);
  rmSync(membership);
  assert.match(await check("join") ?? "", /owns a fabric/);
  assert.match(await check("up", "--fabric-name", "other") ?? "", /owns fabric lab/);
  assert.equal(await check("up"), undefined);
});

test("install refuses a build that could not start, before it writes or restarts anything", async () => {
  const home = mkdtempSync(join(root, "start-"));
  const built = mkdtempSync(join(root, "built-"));
  writeFileSync(join(built, "mf-manifest.json"), "{}");
  assert.equal(await startProblem(home, built), undefined);

  // A checkout that was never built. On 2026-12-08 two services installed from one restarted for three minutes.
  const unbuilt = await startProblem(home, join(root, "no-build"));
  assert.match(unbuilt ?? "", /has no build at .*no-build, so the service could not start/);

  // The member list a seed saved before provider links gained a subnet prefix. The build that added the prefix
  // refused this file, and a service restart would have looped.
  const id = (digit: string) => `SHA256:${digit.repeat(64)}`;
  const authority = join(home, "authority.json");
  writeFileSync(authority, JSON.stringify({
    schema: 1, fabricName: "trio", self: { id: id("1"), credential: "c".repeat(43) }, invites: [],
    accepted: [{ id: id("2"), url: "https://192.168.231.63:39083", name: "member", scopes: ["guest-jobs"], digest: "d".repeat(64),
      links: [{ url: "https://10.203.12.1:39083", mbps: 200000 }] }],
  }), { mode: 0o600 });
  const unreadable = await startProblem(home, built);
  assert.match(unreadable ?? "", /cannot read .*authority\.json: Invalid membership field prefix/);
  assert.match(unreadable ?? "", /Migrate the file/);

  const paths = linux("refused-start");
  const { calls, run } = callsOf();
  await assert.rejects(installService(["up"], {
    run, paths, fabricHome: home, cwd: "/work", execPath: "/usr/bin/node", missingGroups: async () => [],
    startProblem: () => startProblem(home, built),
  }), /cannot read .*authority\.json/);
  assert.deepEqual(calls, []);
  assert.throws(() => statSync(paths.unitPath));
  assert.throws(() => statSync(paths.recordPath));
});
