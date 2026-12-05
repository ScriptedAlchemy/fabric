import assert from "node:assert/strict";
import test from "node:test";
import { discoverLinks, pairLinks } from "../lab/federation/fabric/links.mjs";

test("discoverLinks maps active RoCE v2 GIDs to host interfaces and supports overrides", async () => {
  const root = "/sys/class/infiniband";
  const active = `${root}/nicA/ports/1`;
  const inactive = `${root}/nicB/ports/1`;
  const lists = {
    [root]: ["nicB", "nicA"],
    [`${root}/nicA/ports`]: ["1"],
    [`${root}/nicB/ports`]: ["1"],
    [`${active}/gids`]: ["1", "8", "9"],
  };
  const contents = {
    [`${active}/state`]: "4: ACTIVE\n",
    [`${inactive}/state`]: "2: INIT\n",
    [`${active}/gids/1`]: "0000:0000:0000:0000:0000:ffff:c0a8:0102",
    [`${active}/gid_attrs/types/1`]: "IB/RoCE v1",
    [`${active}/gids/8`]: "::ffff:ac10:5",
    [`${active}/gid_attrs/types/8`]: "RoCE v2\n",
    [`${active}/gids/9`]: "::ffff:10.11.12.13",
    [`${active}/gid_attrs/types/9`]: "RoCE v2",
  };
  const fixture = {
    interfaces: () => ({
      lo: [{ address: "127.0.0.1", cidr: "127.0.0.1/8", internal: true }],
      eth0: [{ address: "192.168.1.2", cidr: "192.168.1.2/24" }],
      eth1: [{ address: "172.16.0.5", cidr: "172.16.0.5/16" }],
    }),
    list: async path => lists[path] ?? [],
    read: async path => contents[path] ?? "",
    probeRdma: async () => ({ available: true, direct: true }),
  };
  const rdma = { kind: "rdma", device: "nicA", port: 1, gidIndex: 8, address: "172.16.0.5", prefix: 16, direct: true };
  const tcpA = { kind: "tcp", address: "192.168.1.2", prefix: 24, encryption: "required" };
  const tcpB = { kind: "tcp", address: "172.16.0.5", prefix: 16, encryption: "required" };
  assert.deepEqual(await discoverLinks(fixture), [rdma, tcpA, tcpB]);
  assert.deepEqual(await discoverLinks({ ...fixture, transport: { device: "nicA", port: 1, gidIndex: 8, address: rdma.address } }),
    [rdma, tcpB]);
  assert.deepEqual(await discoverLinks({ ...fixture, transport: { address: tcpA.address, rdma: false, encryption: "off" } }),
    [{ ...tcpA, encryption: "optional" }]);
});

test("pairLinks prefers RDMA on a shared subnet and returns no pair across separate subnets", () => {
  const tcp = { kind: "tcp", prefix: 24, encryption: "required" };
  const rdma = { kind: "rdma", prefix: 24, direct: true };
  const local = [ { ...tcp, address: "192.168.231.10" }, { ...rdma, address: "10.203.0.10" } ];
  const peer = [ { ...tcp, address: "192.168.1.11" }, { ...rdma, address: "10.203.0.11" } ];
  assert.deepEqual(pairLinks(local, peer), { local: local[1], peer: peer[1] });
  const tcpPeer = { ...tcp, address: "192.168.231.11" };
  assert.deepEqual(pairLinks(local, [tcpPeer, ...peer]), { local: local[1], peer: peer[1] });
  assert.deepEqual(pairLinks(local, [tcpPeer]), { local: local[0], peer: tcpPeer });
  assert.equal(pairLinks(local, [peer[0]]), undefined);
  assert.equal(pairLinks([{ ...local[1], prefix: 16 }], [{ ...peer[1], address: "10.203.1.11" }]), undefined);
});
