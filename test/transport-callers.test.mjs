import "./private-home.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const callers = [
  ["packages/contract/src/membership-tls.ts", "connectProvider", "tcp"],
  ["packages/cli/src/fleet.ts", "openFleet", "rocev2"],
];

test("TLS, fleet roots and mounts get their transport order from the shared selector", () => {
  for (const [path, entry, kind] of callers) {
    const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    const start = source.indexOf(`function ${entry}(`);
    assert.notEqual(start, -1, path);
    const end = source.indexOf("\n}", start);
    const body = source.slice(start, end);
    assert.match(body, new RegExp(`await selectTransports\\([^;]+kind: "${kind}"`), path);
    assert.doesNotMatch(body, /\.sort\(|sharesIpv4Subnet\(|transportCandidates\(/, path);
  }
  const peer = readFileSync(new URL("../packages/peer/src/index.ts", import.meta.url), "utf8");
  assert.match(peer, /async #connect\(peer:[^\n]+\n\s+const routes = await selectTransports\(/);
});
