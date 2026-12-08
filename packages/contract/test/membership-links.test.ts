import assert from "node:assert/strict";
import type { NetworkInterfaceInfo } from "node:os";
import test from "node:test";
import { sharedProviderLinks } from "../src/membership-links.ts";
import { locationWithLinks, membershipDecoder, providerAddress } from "../src/membership.ts";

const id = `SHA256:${"a".repeat(64)}`;
const lan = "https://192.168.231.63:47631";
const cable1 = { url: "https://10.203.12.1:47631", mbps: 200_000 };
const cable2 = { url: "https://10.203.14.1:47631", mbps: 200_000 };
const otherPeer = { url: "https://10.203.12.5:47631", mbps: 400_000 };

function ipv4(address: string, direct = true): NetworkInterfaceInfo {
  return {
    address, family: "IPv4", internal: false, mac: "00:00:00:00:00:00",
    netmask: direct ? "255.255.255.252" : "255.255.255.0", cidr: `${address}/${direct ? 30 : 24}`,
  };
}

test("only shared subnets compete, ranked by the slower end of each link", () => {
  const target = { url: lan, links: [cable1, cable2, otherPeer] };
  const interfaces = { lan: [ipv4("192.168.231.167", false)], cable1: [ipv4("10.203.12.2")], cable2: [ipv4("10.203.14.2")] };
  const speeds = new Map([["lan", 10_000], ["cable1", 100_000], ["cable2", 200_000]]);
  const speed = (name: string) => speeds.get(name);
  assert.deepEqual(sharedProviderLinks(target, interfaces, speed), [cable2.url, cable1.url]);
  speeds.set("cable1", 1000);
  assert.deepEqual(sharedProviderLinks(target, interfaces, speed), [cable2.url]);
  assert.deepEqual(sharedProviderLinks(target, { lan: interfaces.lan }, speed), []);
});

test("provider links are optional and validate HTTPS, numeric IPv4, listener port, speed and duplicates", () => {
  assert.deepEqual(providerAddress({ id, url: lan }), { id, url: lan });
  assert.deepEqual(providerAddress({ id, url: lan, links: [cable1] }), { id, url: lan, links: [cable1] });
  assert.deepEqual(locationWithLinks(lan, JSON.stringify([cable1])), { url: lan, links: [cable1] });
  for (const links of [
    [cable1, cable1],
    [{ ...cable1, url: lan }],
    [{ ...cable1, url: "https://other.example:47631" }],
    [{ ...cable1, url: "https://10.203.12.1:443" }],
    [{ ...cable1, url: "http://10.203.12.1:47631" }],
    [{ ...cable1, mbps: -1 }],
  ]) {
    const input = new TextEncoder().encode(JSON.stringify({ id, url: lan, links }));
    assert.throws(() => membershipDecoder(providerAddress)(input), /Invalid membership field links/);
  }
});
