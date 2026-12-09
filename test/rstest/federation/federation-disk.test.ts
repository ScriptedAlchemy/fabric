import { test } from "@rstest/core";
import { skipReason } from "../capability-test.ts";
import { kernelMissing, remoteBuild } from "./build.ts";
import { checkMachine } from "./machine-node.ts";

test.skipIf(Boolean(kernelMissing))("boots and runs the bundled Node guest from the disk remote", skipReason(kernelMissing), async () => {
  await checkMachine(remoteBuild().disk, () => import("unkernel_remote/machine"));
});
