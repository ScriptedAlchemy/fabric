// The real fleet/openSpan orchestration owns the root leases. Only scheduling, RDMA execution
// and member startup are controlled here so their completion can be held without a VM or NIC.
export const control = { schedule: undefined, send: async () => {}, span: undefined, opened: undefined };
const link = address => ({ url: `https://${address}:443`, prefix: 30, mbps: 100_000, roce: "fixture0" });
export const self = { id: `SHA256:${"a".repeat(64)}`, url: "https://10.80.0.1:443", links: [link("10.80.0.1")] };
export const target = { id: `SHA256:${"b".repeat(64)}`, url: "https://10.80.0.2:443", links: [link("10.80.0.2")] };
export async function enrolledPool() { return { self, schedule: (...args) => control.schedule(...args) }; }
export async function detectRdma() { return { helper: { path: "fixture-rdma", interfaces: [] } }; }
export function probeTransports() { return async () => 0; }
export function startRootRdma(_helper, args) {
  const sent = Promise.resolve().then(() => control.send(args[1]));
  const completion = sent.then(() => ({ code: 0 }), error => ({ code: 1, reason: error.message }));
  return { lines: { async next() { await sent; return { value: "OK 1", done: false }; } }, completion, stop() {} };
}
export async function selectSpanProviders() {
  // A rooted span needs an ARM64 native member; the CLI checks that every member can boot before it starts any.
  return [{ capabilities: { id: self.id, name: "fixture", architecture: "arm64", backends: [{ kind: "native-vm" }],
    limits: { cores: 4, maxGuestMemoryMiB: 512 } } }];
}
export function selectSpanAdmission(selected) { return { selected }; }
export async function prepareSpanMembers() { return { agent: new Uint8Array(1), wasmOnly: new Set() }; }
export async function openFleetSpan() { control.opened?.resolve(); return control.span; }
export function spanRootFits() {}
export function selectSpanAdmission(selected) { return { selected, memberSizes: undefined }; }
