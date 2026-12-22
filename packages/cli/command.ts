// First, because it reads which process started this one.
import "./src/parent.ts";
import { benchUsage, commandUsage, fullHelp, isCommand, onboardingHelp } from "./src/help.ts";
import type { Command } from "./src/help.ts";
import { UsageError } from "./src/usage.ts";
import { quietBrokenPipes } from "./src/output.ts";

quietBrokenPipes();

async function withJobSignals(execute: (signal: AbortSignal) => Promise<number>) {
  const controller = new AbortController();
  const interrupt = () => controller.abort(130);
  const terminate = () => controller.abort(143);
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  try { return await execute(controller.signal); }
  catch (error) {
    if (controller.signal.aborted) return controller.signal.reason === 130 ? 130 : 143;
    throw error;
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
  }
}

async function doctor() {
  const [{ checkNative, prepareWasm }, { installed, location, nativeAssetBase, nativeImageDir, nativePackageDir }] =
    await Promise.all([import("./src/local.ts"), import("./src/build-dir.ts")]);
  process.stdout.write(`Node.js ${process.version}\n${location}\n`);
  const [native, wasm] = await Promise.allSettled([checkNative(), prepareWasm()]);
  if (native.status === "rejected") throw native.reason;
  process.stdout.write(wasm.status === "fulfilled"
    ? `wasm (emulated) ready. Kernel SHA-256 ${wasm.value.wasmKernel}\n`
    : `wasm (emulated) unavailable. ${wasm.reason instanceof Error ? wasm.reason.message : String(wasm.reason)}\n`);
  if (native.value.available) {
    const { hypervisor, imageDigest, pageSize } = native.value;
    const pages = pageSize === undefined ? "" : `. Guest pages ${pageSize / 1024} KiB`;
    process.stdout.write(`native-vm (native) ready via ${hypervisor}. Image SHA-256 ${imageDigest}${pages}\n`);
    if (process.env.FABRIC_NATIVE_IMAGE_DIR === undefined && (await import("@fabric/guest/native-image")).hostPageSize() === 65536 && pageSize !== 65536) {
      process.stdout.write(`Using the default image on a 64 KiB-page host.${installed ? "" : " Run scripts/build-native-vm-image.sh arm64-64k to reduce guest page faults."}\n`);
    }
  } else {
    process.stdout.write(`native-vm (native) unavailable. ${native.value.reason}\n`);
  }
  const [{ detectRdma }, { hostLinks }, { describeTransportLink }] = await Promise.all([
    import("@fabric/guest/rdma"), import("@fabric/contract/transports"), import("./src/membership.ts"),
  ]);
  const { helper, reason } = await detectRdma(nativeAssetBase);
  const devices = new Map(helper?.interfaces.map(link => [link.address, link.roce]));
  for (const link of hostLinks()) {
    const roce = devices.get(link.address);
    process.stdout.write(`Transport ${describeTransportLink(link.address, { ...link, ...(roce && { roce }) })}\n`);
  }
  if (!helper) process.stdout.write(`RoCEv2 unavailable. ${reason}. Fleet roots and mounts use pinned TLS.\n`);
  if (installed && !process.env.UNKERNEL_BUILD_DIR && (process.platform === "linux" || process.platform === "darwin")) {
    const name = `native-${process.platform}-${process.arch}`;
    if (!nativePackageDir) {
      process.stdout.write(`This installation has no @fabric/${name} package, which holds this host's native tools. ` +
        `Reinstall @fabric/cli with optional dependencies, or install the fabric-${name} tarball of the same release beside it.\n`);
    } else if (process.env.FABRIC_NATIVE_IMAGE_DIR === undefined && !(await import("node:fs")).existsSync(`${nativeImageDir}/manifest.json`)) {
      process.stdout.write(`@fabric/${name} has no guest image, so native-vm is unavailable. ` +
        (name === "native-darwin-x64" ? "Use a portable guest on Intel Macs.\n"
          : "Install a full preview for native guests or use --preset portable.\n"));
    }
  }
  return wasm.status === "fulfilled" ? 0 : 1;
}

function helpRequested(args: string[]) {
  return args.length === 1 && (args[0] === "--help" || args[0] === "-h");
}

function usageFromArguments(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof Error && "code" in error ? String(error.code) : "";
  if (code.startsWith("ERR_PARSE_ARGS_") || message.startsWith("--rounds") || message.startsWith("Unknown option") || message.startsWith("Option ")) {
    throw new UsageError(message);
  }
  throw error;
}

async function bench(args: string[]) {
  const [mode, ...rest] = args;
  if (mode === undefined || helpRequested(rest)) {
    process.stdout.write(commandUsage("bench"));
    return 0;
  }
  try {
    if (mode === "local" || mode === "portable") {
      const [{ runBenchCommand }, { benchLocations }] = await Promise.all([import(/* webpackIgnore: true */ "@fabric/bench/cli"), import("./src/build-dir.ts")]);
      return await runBenchCommand(mode, rest, benchLocations);
    }
    if (mode === "browser") {
      const [{ browserBenchmarkCommand }, { startBrowserUi }, { buildDir, resultsDir }] =
        await Promise.all([import(/* webpackIgnore: true */ "@fabric/bench/browser"), import("./src/open.ts"), import("./src/build-dir.ts")]);
      return await browserBenchmarkCommand(rest, startBrowserUi, { buildDir, resultsDir });
    }
    if (mode === "mount") {
      const { mountBenchCommand } = await import("./src/bench-mount.ts");
      return await withJobSignals(signal => mountBenchCommand(rest, signal));
    }
    if (mode === "fleet") {
      const { fleetBenchCommand } = await import("./src/bench-fleet.ts");
      return await withJobSignals(signal => fleetBenchCommand(rest, signal));
    }
    if (mode === "span") {
      const { spanBenchCommand } = await import("./src/bench-span.ts");
      return await withJobSignals(signal => spanBenchCommand(rest, signal));
    }
    if (mode === "speed") {
      const { speedBenchCommand } = await import("./src/bench-speed.ts");
      return await withJobSignals(signal => speedBenchCommand(rest, signal));
    }
    if (mode === "speed-worker" && rest.length === 0) {
      const { runSpeedWorker } = await import("./src/speed-worker.ts");
      return await withJobSignals(async signal => {
        await runSpeedWorker(signal);
        return 0;
      });
    }
    if (mode === "workspace") return await (await import("./src/workspace-bench.ts")).workspaceBenchmarkCommand(rest);
  } catch (error) {
    usageFromArguments(error);
  }
  throw new UsageError(`Usage\n${benchUsage}`);
}

async function main([command, ...args]: string[]) {
  if (command === undefined || command === "--help" || command === "-h" || (command === "help" && !args.length)) {
    process.stdout.write(onboardingHelp);
    return 0;
  }
  if (process.env.FABRIC_BAZEL_VERSION && process.env.FABRIC_BAZEL_VERSION !== (await import("./src/build-dir.ts")).version) {
    throw new Error("Fabric changed during a Bazel session. Restart fabric bazel.");
  }
  if (command === "help") {
    const [topic] = args;
    if (topic === "all" && args.length === 1) {
      process.stdout.write(fullHelp());
      return 0;
    }
    if (!topic || args.length !== 1 || !isCommand(topic)) throw new UsageError("Use fabric help COMMAND. See fabric help all for the command list.");
    process.stdout.write(commandUsage(topic));
    return 0;
  }
  if (!isCommand(command)) throw new UsageError(`Unknown command "${command}". See fabric help all.`);
  if (helpRequested(args)) {
    process.stdout.write(commandUsage(command));
    return 0;
  }
  return dispatch(command, args);
}

async function dispatch(command: Command, args: string[]): Promise<number> {
  const help = () => { process.stdout.write(commandUsage(command)); };
  const job = (run: (signal: AbortSignal) => Promise<number>) => withJobSignals(signal => run(signal).catch(usageFromArguments));
  switch (command) {
    case "ci": return job(async () => (await import("./src/ci.ts")).ciCommand(args));
    case "init":
    case "add": return job(async signal => (await import("./src/setup.ts")).setupCommand(command, args, signal));
    case "agent": return job(async signal => (await import("./src/agent-tools.ts")).agentCommand(args, signal));
    case "build": return job(async signal => (await import("./src/task-build.ts")).buildTasks(args, signal));
    case "tasks":
    case "call": return job(async signal => (await import("./src/task-command.ts")).remoteTasks(command, args, signal));
    case "bindgen": return job(async signal => (await import("./src/bindgen.ts")).bindgenCommand(args, signal));
    case "on": return job(async signal => (await import("./src/on.ts")).onCommand(args, signal));
    case "dev": return job(async signal => (await import("./src/environments.ts")).developmentCommand(args, signal));
    case "submit": return job(async signal => (await import("./src/submit.ts")).submitCommand(args, signal));
    case "env": return job(async signal => (await import("./src/environments.ts")).environmentCommand(args, signal));
    case "dashboard": return job(async signal => (await import("./src/dashboard.ts")).dashboardCommand(args, signal));
    case "ps":
    case "top":
    case "logs":
    case "inspect":
    case "explain":
    case "cancel":
    case "wait": return job(async signal => (await import("./src/jobs.ts")).jobCommand(command, args, signal));
    case "run":
    case "prepare": return withJobSignals(async signal => (await import("./src/run.ts")).run(args, signal, help, command));
    case "image": return job(async signal => (await import("./src/image-command.ts")).imageCommand(args, signal, help));
    case "batch": return job(async signal => (await import("./src/fleet.ts")).batchCommand(args, signal));
    case "groups": return job(async signal => (await import("./src/groups.ts")).groupsCommand(args, signal));
    case "fleet": return job(async signal => (await import("./src/fleet-update.ts")).fleetCommand(args, signal));
    case "update": return job(async signal => (await import("./src/update.ts")).updateCommand(args, signal));
    case "bazel": return withJobSignals(async signal => (await import("./src/bazel.ts")).serveBazel(args, signal));
    case "quiet": return (await import("./src/quiet.ts")).quietCommand(args).catch(usageFromArguments);
    case "discover": return (await import("./src/status.ts")).discoverCommand(args).catch(usageFromArguments);
    case "status": return (await import("./src/status.ts")).statusCommand(args).catch(usageFromArguments);
    case "uninstall": return (await import("./src/uninstall.ts")).uninstallCommand(args).catch(usageFromArguments);
    case "storage":
    case "clean": return (await import("./src/storage.ts")).storageCommand(command, args).catch(usageFromArguments);
    case "span": return (await import("./src/span.ts")).spanCommand(args, help).catch(usageFromArguments);
    case "doctor":
      if (args.length) throw new UsageError("fabric doctor takes no arguments.");
      return doctor();
    case "open":
      await (await import("./src/open.ts")).openCommand(args);
      return 0;
    case "share": return job(async signal => (await import("./src/share.ts")).shareCommand(args, signal));
    case "unshare": return job(async signal => (await import("./src/share.ts")).unshareCommand(args, signal));
    case "shell": return (await import("./src/shell.ts")).shellCommand(args);
    case "bench": return bench(args);
    case "service": return (await import("./src/service.ts")).serviceCommand(args);
    case "up":
    case "invite":
    case "join":
    case "ls":
    case "route":
    case "approve":
    case "revoke": return (await import("./src/membership.ts")).membershipCommand(command, args);
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const problem = error instanceof Error ? error.message : String(error);
  if (process.connected && process.send && process.env.FABRIC_SUBMIT_TOKEN) {
    process.send({ token: process.env.FABRIC_SUBMIT_TOKEN, problem }, () => {});
  }
  process.stderr.write(`fabric: ${problem}\n`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
