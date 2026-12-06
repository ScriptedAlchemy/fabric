#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { fstatSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { parseArgs } from "node:util";
import { parseReceipt } from "@fabric/contract";
import { FabricUnavailableError } from "@fabric/guest";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { checkNative, localNative, localWasm, prepareWasm } from "./local.ts";
import { membershipCommand, membershipCommands, membershipUsage } from "./membership.ts";

const usage = `Usage
  fabric run [--preset local|portable] [--report-fd FD] -- COMMAND [ARG ...]
  fabric doctor
${membershipUsage}
  fabric --help

local prefers a native VM and reports when it falls back to Wasm.
portable always uses Wasm.
Run reports go to stderr by default. Use --report-fd with an open descriptor
of 3 or higher to get separate workload stdout, workload stderr, and reports.
`;

class UsageError extends Error {}

function parseRunArgs(args: string[]) {
  const delimiter = args.indexOf("--");
  let flags;
  try {
    flags = parseArgs({
      args: delimiter === -1 ? args : args.slice(0, delimiter),
      options: {
        preset: { type: "string", default: "local" },
        "report-fd": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    }).values;
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  if (flags.help) return { help: true } as const;
  const preset = flags.preset;
  if (preset !== "local" && preset !== "portable") throw new UsageError(`Unknown preset "${preset}". Use local or portable.`);
  const [file, ...argv] = delimiter === -1 ? [] : args.slice(delimiter + 1);
  if (!file) throw new UsageError("Pass a Linux command after --.");
  const reportFd = flags["report-fd"] === undefined ? 2 : Number(flags["report-fd"]);
  if (flags["report-fd"] !== undefined) {
    if (!/^\d+$/.test(flags["report-fd"]) || !Number.isSafeInteger(reportFd) ||
        reportFd < 3 || reportFd > 0x7fffffff) throw new UsageError("--report-fd needs an open descriptor of 3 or higher.");
    try {
      fstatSync(reportFd);
    } catch {
      throw new UsageError(`Report descriptor ${reportFd} is not open.`);
    }
  }
  return { help: false, preset, command: [file, ...argv], reportFd } as const;
}

async function run(args: string[]) {
  const options = parseRunArgs(args);
  if (options.help) {
    process.stdout.write(usage);
    return 0;
  }
  const { command, preset, reportFd } = options;
  let stderrEndsMidLine = false;
  const stdout = (chunk: Uint8Array) => { process.stdout.write(chunk); };
  const stderr = (chunk: Uint8Array) => {
    if (!chunk.length) return;
    stderrEndsMidLine = chunk.at(-1) !== 10;
    process.stderr.write(chunk);
  };
  const report = (line: string) => {
    if (reportFd === 2) {
      process.stderr.write(`${stderrEndsMidLine ? "\n" : ""}${line}\n`);
      stderrEndsMidLine = false;
    } else writeSync(reportFd, line + "\n");
  };

  const controller = new AbortController();
  const interrupt = () => controller.abort(130);
  const terminate = () => controller.abort(143);
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  const { signal } = controller;
  try {
    const { id } = await providerIdentity().catch(error => {
      throw new Error(`Could not initialize Fabric provider identity. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    });
    signal.throwIfAborted();
    let native;
    if (preset === "local") {
      try {
        native = await localNative(command, signal, stdout, stderr);
      } catch (error) {
        if (!(error instanceof FabricUnavailableError) || error.capability !== "native-vm") throw error;
        report(`fabric: native-vm unavailable. ${error.reason}. Falling back to wasm (emulated).`);
      }
    }
    const result = native ?? await localWasm(command, signal, stdout, stderr);
    const { observed, timings, backend } = result;
    const exitCode = result.exitCode ?? (result.signalNumber == null ? undefined : 128 + result.signalNumber);
    if (exitCode === undefined) throw new Error("The guest did not report an exit status.");
    const receipt = parseReceipt({
      kind: "guest",
      job: randomUUID(),
      provider: { id, name: hostname() },
      backend,
      placement: { onlineCpus: observed.onlineCpus, cpuList: observed.online, memoryMiB: observed.linuxMemTotalMiB },
      timings,
      decided: { provider: "pinned", backend: preset === "portable" ? "pinned" : "provider-rule" },
    });
    if (!receipt.ok) throw new Error(`Invalid local guest receipt at ${receipt.error.path}. ${receipt.error.message}`);
    report(`fabric: receipt ${JSON.stringify(receipt.value)}`);
    return exitCode;
  } catch (error) {
    if (signal.aborted) return signal.reason === 130 ? 130 : 143;
    report(`fabric: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
  }
}

async function doctor() {
  const [native, wasm] = await Promise.allSettled([checkNative(), prepareWasm()]);
  if (native.status === "rejected") throw native.reason;
  process.stdout.write(`Node.js ${process.version}\n`);
  process.stdout.write(wasm.status === "fulfilled"
    ? `wasm (emulated) ready. Kernel SHA-256 ${wasm.value.wasmKernel}\n`
    : `wasm (emulated) unavailable. ${wasm.reason instanceof Error ? wasm.reason.message : String(wasm.reason)}\n`);
  process.stdout.write(native.value.available
    ? `native-vm (native) ready via ${native.value.hypervisor}. Image SHA-256 ${native.value.imageDigest}\n`
    : `native-vm (native) unavailable. ${native.value.reason}\n`);
  return wasm.status === "fulfilled" ? 0 : 1;
}

async function main([command, ...args]: string[]) {
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(usage);
    return 0;
  }
  if (command === "run") return run(args);
  if (command === "doctor") {
    if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
      process.stdout.write(usage);
      return 0;
    }
    if (args.length) throw new UsageError("fabric doctor takes no arguments.");
    return doctor();
  }
  if (membershipCommands.some(entry => entry === command)) return membershipCommand(command, args);
  throw new UsageError(`Unknown command "${command}". See fabric --help.`);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`fabric: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
