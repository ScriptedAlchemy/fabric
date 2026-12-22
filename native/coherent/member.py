#!/usr/bin/env python3
"""Attach one coherent worker to its peer, directly over pinned TLS or through two OpenSSH forwards."""
import fcntl
import json
import os
import re
import socket
import ssl
import subprocess
import sys
from contextlib import ExitStack
from pathlib import Path

CHANNELS = ("ram", "control")
CONNECT_SECONDS = 20
# From linux/tls.h.
SOL_TLS, TLS_TX, TLS_RX = 282, 1, 2


def available_mib():
    """MemAvailable, less the kernel's misc reclaimable pool, as the provider's own reader measures it.

    MemAvailable counts that pool, but a driver shrinker gives it back far more slowly than page cache, so a
    guest sized from it meets host pressure instead of memory."""
    fields = {}
    for line in Path("/proc/meminfo").read_text().splitlines():
        name, value = line.split(":")
        fields[name] = int(value.split()[0])
    if "MemAvailable" not in fields:
        raise RuntimeError("the host does not report MemAvailable")
    pooled = max(0, fields.get("KReclaimable", 0) - fields.get("SReclaimable", 0)) if "KReclaimable" in fields else 0
    return max(0, fields["MemAvailable"] - pooled) // 1024


def say(kind, value):
    print(f"FABRIC_COHERENT_{kind} {value}", flush=True)


def hear():
    """Read one line without buffering past it. The worker reads the console from the same descriptor."""
    line = bytearray()
    while (byte := os.read(0, 1)) != b"\n":
        if not byte:
            raise RuntimeError("the controller closed before the hosts were connected")
        line += byte
    return json.loads(line)


def addresses():
    """IPv4 addresses on physical interfaces with a known speed."""
    found = []
    for link in json.loads(subprocess.check_output(["ip", "-j", "-4", "address", "show", "up"])):
        device = Path("/sys/class/net") / link["ifname"]
        if not (device / "device").exists():
            continue
        try:
            speed = int((device / "speed").read_text())
        except OSError:
            continue
        if speed > 0:
            found += [{"address": a["local"], "prefix": a["prefixlen"], "mbps": speed,
                       "rocev2": (device / "device/infiniband").exists()} for a in link["addr_info"]]
    return found


def cores():
    """Physical CPUs by core type. A guest CPU's feature registers follow the core it runs on."""
    types = {}
    for cpu in sorted(os.sched_getaffinity(0)):
        device = Path(f"/sys/devices/system/cpu/cpu{cpu}")
        midr = (device / "regs/identification/midr_el1").read_text().strip()
        kind = types.setdefault(midr, {"cpus": [], "capacity": 0})
        kind["cpus"].append(cpu)
        kind["capacity"] = int((device / "cpu_capacity").read_text())
    return types


def certificate(directory, cleanup):
    """A key for this session only. The controller carries its certificate to the other host over SSH."""
    key, cert = directory / "key.pem", directory / "cert.pem"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-noenc",
                    "-days", "2", "-subj", "/CN=fabric-coherent", "-keyout", key, "-out", cert],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    cleanup.callback(key.unlink)
    cleanup.callback(cert.unlink)
    return key, cert


def tls(server, key, cert, peer):
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER if server else ssl.PROTOCOL_TLS_CLIENT)
    # OpenSSL 3.0 hands the kernel both directions of an AES-GCM TLS 1.2 connection, and only sending under 1.3.
    context.minimum_version = context.maximum_version = ssl.TLSVersion.TLSv1_2
    context.set_ciphers("ECDHE-ECDSA-AES128-GCM-SHA256")
    context.options |= ssl.OP_ENABLE_KTLS | ssl.OP_NO_RENEGOTIATION | ssl.OP_NO_TICKET
    context.check_hostname = False
    context.verify_mode = ssl.CERT_REQUIRED
    context.load_verify_locations(cadata=peer)
    context.load_cert_chain(cert, key)
    return context


def direct(offer, primary, context):
    """Connect both channels to the host whose certificate SSH delivered, and let the kernel run the cipher."""
    links = {}
    if primary:
        with socket.create_server((offer["address"], 0)) as listener:
            listener.settimeout(CONNECT_SECONDS)
            say("PORT", listener.getsockname()[1])
            while len(links) < len(CHANNELS):
                raw = listener.accept()[0]
                raw.settimeout(CONNECT_SECONDS)
                try:
                    link = context.wrap_socket(raw, server_side=True)
                except OSError:
                    raw.close()
                    continue
                links[CHANNELS[link.recv(1)[0]]] = link
    else:
        for index, channel in enumerate(CHANNELS):
            raw = socket.create_connection((offer["address"], offer["port"]), CONNECT_SECONDS,
                                           source_address=(offer["source"], 0))
            links[channel] = context.wrap_socket(raw)
            links[channel].sendall(bytes([index]))
    for link in links.values():
        link.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        for direction in (TLS_TX, TLS_RX):
            # The worker writes plain bytes to this socket, so an unencrypted direction must never reach it.
            if not any(link.getsockopt(SOL_TLS, direction, 4)):
                raise RuntimeError("the kernel did not take over TLS for the direct link")
    return [links[channel] for channel in CHANNELS]


def forwarded(directory, cleanup):
    """Hosts that share no network meet through the controller's OpenSSH forwards."""
    listeners = []
    for name in CHANNELS:
        path = directory / name
        listener = cleanup.enter_context(socket.socket(socket.AF_UNIX))
        listener.settimeout(CONNECT_SECONDS)
        listener.bind(str(path))
        cleanup.callback(path.unlink)
        listener.listen(1)
        listeners.append(listener)
    say("LISTENING", "ready")
    return [listener.accept()[0] for listener in listeners]


def main():
    directory = Path(sys.argv[1])
    needed = int(sys.argv[2])
    primary = sys.argv[4] == "primary"
    if not re.fullmatch(r"/tmp/fc-[a-f0-9]{24}-[ab]", str(directory)):
        raise ValueError("invalid coherent session directory")
    if (available := available_mib()) < needed:
        say("REFUSED", f"{available} MiB available, {needed} MiB needed with the host reserve")
        sys.exit(1)
    with ExitStack() as cleanup:
        directory.mkdir(mode=0o700)
        cleanup.callback(directory.rmdir)
        key, cert = certificate(directory, cleanup)
        say("HOST", json.dumps({"boot": Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
                                "cores": cores(), "addresses": addresses(), "certificate": cert.read_text()}))
        offer = hear()
        link = offer["link"]
        links = direct(link, primary, tls(primary, key, cert, link["certificate"])) if link else forwarded(directory, cleanup)
        for link in links:
            cleanup.callback(link.close)
        copies = [fcntl.fcntl(link, fcntl.F_DUPFD_CLOEXEC, 6) for link in links]

    # ExitStack must close the original sockets before we reuse fd 3 and 4.
    for fd, copy in enumerate(copies, 3):
        os.set_blocking(copy, True)
        os.dup2(copy, fd, inheritable=True)
        os.close(copy)
    os.sched_setaffinity(0, offer["cpus"])
    os.execv(sys.argv[3], sys.argv[3:])


if __name__ == "__main__":
    main()
