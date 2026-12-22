/**
 * Limits how fast guests open connections beyond the local network. Home gateways stop routing when one host opens
 * thousands of connections a second. A connection over the limit waits for its turn, so the guest sees a slow connect.
 */
import { readFile } from "node:fs/promises";
import type { Duplex } from "node:stream";

export interface ConnectionLimits {
  /** Sustained new connections a second, and how many can start at once after a quiet spell. */
  perSecond: number;
  burst: number;
  /** Connections started and not yet answered: recent ones for all guests, and all of them for each. */
  pending: number;
  guestPending: number;
}

/** New internet connections a second for all guests of one provider together, unless it sets its own. */
export const defaultConnectionRate = 20;

// Hosts behind one gateway do not know of each other, so the default leaves room for several.
const connectionLimits = (perSecond: number): ConnectionLimits => ({ perSecond, burst: perSecond * 5, pending: 512, guestPending: 256 });

/** Connections one guest can have waiting. The guest repeats a packet dropped past this. */
const maxWaiting = 256;

/**
 * An unanswered connection counts for the host this long, and after that only for its guest. The rate bounds how many
 * start in that time, so guests that nobody answers cannot take every place from the others.
 */
const recentMs = 5000;

/** Starts a connection. The caller calls `settled` once the connection is answered, refused or given up. */
type Start = (settled: () => void) => void;
interface Waiting { start: Start; /** False once the guest has given up, which costs no turn. */ wanted: () => boolean }

export interface GuestConnections {
  /** Run `start` when both budgets allow it, in request order. False when too many already wait. */
  request(start: Start, wanted?: () => boolean): boolean;
  /** Forget what waits and return what is pending. */
  close(): void;
}

/** Shares one budget among guests, taking turns between those that wait. */
export function connectionScheduler({ perSecond, burst, pending, guestPending }: ConnectionLimits =
  connectionLimits(defaultConnectionRate), now = () => performance.now()) {
  const guests = new Set<{ pending: number; waiting: Waiting[]; closed: boolean }>();
  let tokens = burst, filledAt = now(), pendingHere = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** The next guest whose turn it is and that has a connection waiting. */
  function next() {
    for (const guest of guests) {
      while (guest.waiting.length && !guest.waiting[0]!.wanted()) guest.waiting.shift();
      if (guest.waiting.length && guest.pending < guestPending) return guest;
    }
    return undefined;
  }

  let pumping = false;
  function pump() {
    if (pumping) return;
    pumping = true;
    clearTimeout(timer);
    const at = now();
    tokens = Math.min(burst, tokens + (at - filledAt) * perSecond / 1000);
    filledAt = at;
    for (let guest = next(); guest && pendingHere < pending; guest = next()) {
      if (tokens < 1) {
        timer = setTimeout(pump, Math.ceil((1 - tokens) * 1000 / perSecond));
        timer.unref();
        break;
      }
      const taken = guest, { start } = guest.waiting.shift()!;
      // The next turn goes to another guest.
      guests.delete(taken);
      guests.add(taken);
      tokens -= 1;
      pendingHere += 1;
      taken.pending += 1;
      let recent = true;
      const age = () => {
        clearTimeout(aging);
        if (recent) pendingHere -= 1;
        recent = false;
      };
      const aging = setTimeout(() => { age(); pump(); }, recentMs);
      aging.unref();
      start(() => {
        age();
        taken.pending -= 1;
        pump();
      });
    }
    pumping = false;
  }

  return function guestConnections(): GuestConnections {
    const entry = { pending: 0, waiting: [] as Waiting[], closed: false };
    const open = new Set<() => void>();
    guests.add(entry);
    return {
      request(start, wanted = () => true) {
        if (entry.closed) return false;
        if (entry.waiting.length >= maxWaiting) entry.waiting = entry.waiting.filter(other => other.wanted());
        if (entry.waiting.length >= maxWaiting) return false;
        entry.waiting.push({ wanted, start(settled) {
          const done = () => { if (open.delete(done)) settled(); };
          open.add(done);
          start(done);
        } });
        pump();
        return true;
      },
      close() {
        entry.closed = true;
        entry.waiting.length = 0;
        guests.delete(entry);
        for (const done of [...open]) done();
      },
    };
  };
}

let guestsHere = connectionScheduler();

/** Every guest this process launches shares one budget. */
export const guestConnections = () => guestsHere();

/** Set the budget of the guests this process launches from now on. */
export function limitGuestConnections(perSecond: number) {
  guestsHere = connectionScheduler(connectionLimits(perSecond));
}

/** Local networks, tailnets, loopback and multicast. Peers there do not cross the internet gateway. */
function localAddress(frame: Buffer, at: number, version: 4 | 6): boolean {
  const first = frame[at]!, second = frame[at + 1]!;
  if (version === 6) {
    // ::ffff:a.b.c.d is an IPv4 address, and QEMU connects to it as one.
    if (frame.subarray(at, at + 12).equals(mappedPrefix)) return localAddress(frame, at + 12, 4);
    return first === 0xff || (first & 0xfe) === 0xfc || (first === 0xfe && second >= 0x80) ||
      frame.subarray(at, at + 15).every(byte => byte === 0);
  }
  return first === 0 || first === 10 || first === 127 || first >= 224 || (first === 172 && (second & 0xf0) === 16) ||
    (first === 192 && second === 168) || (first === 169 && second === 254) || (first === 100 && (second & 0xc0) === 64);
}
const mappedPrefix = Buffer.from("00000000000000000000ffff", "hex");

const ethernet = 14, tcp = 6, udp = 17;

/** Part of a TCP packet for the internet. Linux never splits one, and the parts would hide that it opens a connection. */
const tcpFragment = (frame: Buffer) => frame.length >= ethernet + 20 && frame.readUInt16BE(12) === 0x0800 &&
  frame[ethernet + 9] === tcp && (frame.readUInt16BE(ethernet + 6) & 0x3fff) !== 0 && !localAddress(frame, ethernet + 16, 4);

/** The transport header of a TCP or UDP frame bound for the internet. */
function internetFlow(frame: Buffer) {
  if (frame.length < ethernet + 28) return;
  const type = frame.readUInt16BE(12);
  let protocol: number, transport: number, destination: number;
  if (type === 0x0800) {
    // Only a first fragment has the ports.
    if ((frame.readUInt16BE(ethernet + 6) & 0x1fff) !== 0) return;
    protocol = frame[ethernet + 9]!;
    transport = ethernet + (frame[ethernet]! & 0x0f) * 4;
    destination = ethernet + 16;
  } else if (type === 0x86dd) {
    protocol = frame[ethernet + 6]!;
    transport = ethernet + 40;
    destination = ethernet + 24;
  } else return;
  if ((protocol !== tcp && protocol !== udp) || frame.length < transport + (protocol === tcp ? 20 : 8) ||
      localAddress(frame, destination, type === 0x0800 ? 4 : 6)) return;
  const opens = protocol === tcp && (frame[transport + 13]! & 0x12) === 0x02;
  return { protocol, opens, key: () => protocol + frame.toString("latin1", destination, transport + 4),
    peer: () => procPeer(frame.subarray(destination, destination + (type === 0x0800 ? 4 : 16)), frame.readUInt16BE(transport + 2)) };
}

/** QEMU's user networking gives up on an unanswered connection after 75 seconds, even if the guest did long before. */
const connectTimeoutMs = 75_000;
const watchMs = 250;

/** This host's unanswered TCP connections by remote address, both as Linux prints them. */
async function hostConnecting() {
  const peers = new Map<string, number>();
  const [ipv4, ipv6] = await Promise.all([readFile("/proc/net/tcp", "latin1"), readFile("/proc/net/tcp6", "latin1").catch(() => "")]);
  for (const line of (ipv4 + ipv6).split("\n")) {
    const [, , peer, state] = line.trim().split(/\s+/, 4);
    if (state === "02") peers.set(peer!, (peers.get(peer!) ?? 0) + 1);
  }
  return peers;
}

/**
 * Settles connections the host no longer has open. The guest says nothing when a connection is refused, so without
 * this each refusal would count as pending until the timeout.
 */
export function connectionWatch(read: () => Promise<ReadonlyMap<string, number>> = hostConnecting, now = () => performance.now()) {
  const peers = new Map<string, Map<() => void, number>>();
  let watching = false;
  async function look() {
    const at = now(), connecting = await read().catch(() => undefined);
    if (connecting) for (const [peer, started] of peers) {
      // One that just started may not be in the table yet.
      const settled = [...started].filter(([, since]) => at - since >= watchMs);
      for (const [done] of settled.slice(0, Math.max(0, settled.length - (connecting.get(peer) ?? 0)))) done();
    }
    watching = false;
    schedule();
  }
  function schedule() {
    if (watching || !peers.size) return;
    watching = true;
    setTimeout(look, watchMs).unref();
  }
  /** Calls `settled` once, when the connection ends or the caller calls the returned function. */
  return function track(peer: string, settled: () => void) {
    const done = () => {
      clearTimeout(timer);
      const started = peers.get(peer);
      if (!started?.delete(done)) return;
      if (!started.size) peers.delete(peer);
      settled();
    };
    const timer = setTimeout(done, connectTimeoutMs);
    timer.unref();
    if (!peers.has(peer)) peers.set(peer, new Map());
    peers.get(peer)!.set(done, now());
    schedule();
    return done;
  };
}

const hostConnections = connectionWatch();

/** A frame's destination as /proc/net/tcp prints it: 32-bit words in the host's little-endian order. */
function procPeer(address: Buffer, port: number) {
  let words = "";
  for (let at = 0; at < address.length; at += 4) words += address.readUInt32LE(at).toString(16).padStart(8, "0");
  return `${words}:${port.toString(16).padStart(4, "0")}`.toUpperCase();
}
const udpIdleMs = 60_000;
/** Guest packets QEMU has not taken back yet. Past this they are lost, as on any full link. */
const maxQueuedBytes = 16 << 20;

/**
 * Pass a guest's outgoing Ethernet frames from `source` to `sink`, holding the first packet of each new internet
 * connection until the scheduler starts it. QEMU's filter-redirector puts a 32-bit length before each frame.
 */
export function gateFrames(source: Duplex, sink: Duplex, guest: GuestConnections,
  { now = () => performance.now(), track = hostConnections } = {}) {
  const waiting = new Map<string, { first: number; last: number }>();
  const connecting = new Map<string, () => void>();
  const datagrams = new Map<string, number>();
  let partial: Buffer = Buffer.alloc(0);

  const send = (packets: Buffer) => {
    if (packets.length && sink.writable && sink.writableLength < maxQueuedBytes) sink.write(packets);
  };
  function hold(key: string, packet: Buffer, repeats: boolean, start: Start) {
    const at = now(), known = waiting.get(key);
    if (known) {
      known.last = at;
      return;
    }
    const copy = Buffer.from(packet), seen = { first: at, last: at };
    waiting.set(key, seen);
    if (!guest.request(settled => {
      waiting.delete(key);
      start(settled);
      send(copy);
    }, () => {
      // Linux repeats an unanswered opening packet after a second, then at most doubles the gap. Silence past the
      // next repeat means the guest's program gave up.
      const wanted = !repeats || now() <= seen.last + (seen.last - seen.first) + 1500;
      if (!wanted) waiting.delete(key);
      return wanted;
    })) waiting.delete(key);
  }
  /** Whether the packet can go on now. */
  function pass(packet: Buffer) {
    const frame = packet.subarray(4);
    if (tcpFragment(frame)) return false;
    const flow = internetFlow(frame);
    if (!flow) return true;
    if (flow.protocol === tcp) {
      if (!flow.opens) {
        // The guest answers a completed connection, or resets one it gave up.
        if (connecting.size) connecting.get(flow.key())?.();
        return true;
      }
      const key = flow.key();
      if (connecting.has(key)) return true;
      hold(key, packet, true, settled => {
        connecting.set(key, track(flow.peer(), () => { connecting.delete(key); settled(); }));
      });
      return false;
    }
    const key = flow.key(), at = now(), last = datagrams.get(key);
    if (last !== undefined && at - last < udpIdleMs) {
      datagrams.delete(key);
      datagrams.set(key, at);
      return true;
    }
    hold(key, packet, false, settled => {
      const started = now();
      for (const [old, seen] of datagrams) {
        if (started - seen < udpIdleMs) break;
        datagrams.delete(old);
      }
      datagrams.set(key, started);
      settled();
    });
    return false;
  }

  // Always keep reading. QEMU stops serving the guest while a write to this socket blocks.
  source.on("data", (chunk: Buffer) => {
    const data = partial.length ? Buffer.concat([partial, chunk]) : chunk;
    let from = 0, at = 0;
    while (data.length - at >= 4) {
      const end = at + 4 + data.readUInt32BE(at);
      if (end > data.length) break;
      if (!pass(data.subarray(at, end))) {
        send(data.subarray(from, at));
        from = end;
      }
      at = end;
    }
    send(data.subarray(from, at));
    partial = data.subarray(at);
  });
  const close = () => {
    guest.close();
    for (const done of [...connecting.values()]) done();
  };
  // The VM's exit reports itself. These sockets only end with it.
  for (const stream of [source, sink]) stream.on("error", close).on("close", close);
}

/**
 * Answer a launcher that dials for its guest. It writes "?" before each internet connection and "." once that
 * connection is answered or has failed. Each "!" lets the longest-waiting one start.
 */
export function gateRequests(channel: Duplex, guest: GuestConnections) {
  const started: (() => void)[] = [];
  channel.on("data", (chunk: Buffer) => {
    for (const byte of chunk) {
      if (byte === 0x2e) started.shift()?.();
      else guest.request(settled => {
        started.push(settled);
        if (channel.writable) channel.write("!");
      });
    }
  });
  const close = () => guest.close();
  channel.on("error", close).on("close", close);
}
