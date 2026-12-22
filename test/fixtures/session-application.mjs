import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { expose } from "@fabric/application/expose";
import { CI } from "./session-application-contract.mjs";

globalThis.__fabricSessionEvaluations = (globalThis.__fabricSessionEvaluations ?? 0) + 1;

export const { descriptor, open } = expose(CI, ({ resources, readAsset, configuration }) => {
  const { workspace } = resources;
  return {
    branch() {
      process.stdout.write("application output\n");
      execFileSync("/bin/sh", ["-c", "echo child output"], { stdio: "inherit" });
      return configuration?.target.branch ?? "default";
    },
    async identity() {
      return { platform: process.platform, boot: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
        pid: process.pid, workspace, asset: Buffer.from(await readAsset("label.txt")).toString() };
    },
    async build(content) {
      await writeFile(join(workspace, "output"), content);
      return content;
    },
    async wait(_, { signal }) {
      try {
        await writeFile(join(workspace, "waiting"), "");
        await setTimeout(120_000, undefined, { signal });
        return null;
      } finally { await writeFile(join(workspace, "cancelled"), "yes"); }
    },
    block(ms) {
      writeFileSync(join(workspace, "blocking"), "");
      const end = Date.now() + ms;
      while (Date.now() < end);
      return null;
    },
    fail() { throw new Error("fixture build failed"); },
    crash() { process.exit(71); },
    async *events() {
      try { yield 1; yield 2; }
      finally { await writeFile(join(workspace, "stream-returned"), "yes"); }
    },
    async close() {
      if (configuration?.failClose) throw new Error("fixture close failed");
      await writeFile(join(workspace, "service-closed"), "yes");
    },
  };
});
