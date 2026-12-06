import type { CapabilityDescriptor } from "@fabric/contract";
import { run } from "./machine.ts";

export const descriptor = {
  id: "fabric.run",
  contracts: [1],
  verbs: [{
    name: "run",
    description: "Run a command in a one-CPU Linux guest with 256 MiB of memory.",
    input: {
      type: "object",
      required: ["command"],
      properties: { command: { type: "string" }, args: { type: "array", items: { type: "string" } } },
    },
    output: {
      type: "object",
      required: ["exitCode", "signal", "stdout", "stderr"],
      properties: {
        exitCode: { type: "integer", nullable: true },
        signal: { type: "integer", nullable: true },
        stdout: { type: "string" },
        stderr: { type: "string" },
      },
    },
  }],
} satisfies CapabilityDescriptor;

export function open({ readAsset, signal }: {
  readAsset: (path: string) => Promise<Uint8Array>;
  signal: AbortSignal;
}) {
  return {
    async invoke(_verb: string, { command, args }: { command: string; args?: string[] }) {
      const kernel = await readAsset("unkernel.wasm");
      const { exitCode, signal: stoppedBy, stdout, stderr } = await run(command, args, { kernel, cpus: 1, memoryMiB: 256, signal });
      return { exitCode, signal: stoppedBy, stdout, stderr };
    },
  };
}
