import { capabilityTest } from "./capability-test.ts";
import { checkMachine } from "./machine-node.ts";

const origin = process.env.FABRIC_RSTEST_ORIGIN;
capabilityTest("boots the built Node remote over HTTP", !origin && "needs a built Wasm kernel", async () => {
  await checkMachine(new URL("/node/mf-manifest.json", origin).href);
});
