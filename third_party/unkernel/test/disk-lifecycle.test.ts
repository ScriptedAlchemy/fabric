// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
// Owned disk cleanup and direct reads, without a guest kernel or network.
import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { CowDisk, DirectBlocks, MAX_DEVS, SUBMIT_DEFER, ZeroBase } from "../js/core/block.ts";
import { buildDisks, closeDisk, type DeviceRegistry } from "../js/core/devices.ts";
import { DistroDisk, openDisks, openDistro } from "../js/core/distro.ts";
import { GuestMemory } from "../js/core/guest-memory.ts";
import { createKernelOn, type Platform } from "../js/core/instance.ts";
import { Kernel } from "../js/core/kernel.ts";
import { FileBase, FileDisk, openDisk } from "../js/node/disk.ts";

const B = 4096;
const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));

function file(t: TestContext): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unkernel-disk-lifecycle-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const image = path.join(dir, "image");
	fs.writeFileSync(image, new Uint8Array(4 * B));
	return image;
}

function tracked<T extends { close(): void }>(t: TestContext, disk: T) {
	const close = disk.close.bind(disk), closed = Promise.withResolvers<void>();
	let calls = 0;
	disk.close = () => { calls++; close(); closed.resolve(); };
	t.after(() => { if (!calls) disk.close(); });
	return { disk, closed: closed.promise, calls: () => calls };
}

function platform(disks: DeviceRegistry["disks"], backends: DeviceRegistry["backends"] = {}): Platform {
	return { defaultKernel: () => module, devices: { disks, backends } };
}

test("failed network setup closes owned file disks and preserves caller-owned disks", async t => {
	const image = file(t);
	const owned = tracked(t, new FileDisk(image)), borrowed = tracked(t, new FileDisk(image));
	const reason = new Error("network setup failed");
	await assert.rejects(createKernelOn(platform({ file: () => owned.disk }, { direct: () => { throw reason; } }), {
		disks: [{ kind: "file", path: image }, borrowed.disk], net: { kind: "net", backend: { kind: "direct" } }, vsock: false,
	}), error => error === reason);
	assert.equal(owned.calls(), 1);
	assert.throws(() => fs.fstatSync(owned.disk.fd), { code: "EBADF" });
	assert.equal(borrowed.calls(), 0);
	assert.equal(fs.fstatSync(borrowed.disk.fd).size, 4 * B);
});

test("a constructor failure closes opened disk specs before an instance owns them", async t => {
	const owned = tracked(t, new FileDisk(file(t)));
	const reason = new Error("host log callback failed");
	await assert.rejects(createKernelOn(platform({ file: () => owned.disk }), {
		disks: [{ kind: "file", path: owned.disk.path }], cpus: 2, vsock: false, log: () => { throw reason; },
	}), error => error === reason);
	assert.equal(owned.calls(), 1);
});

test("an optional-disk logging failure closes opened specs but preserves borrowed disks", async t => {
	const image = file(t);
	const owned = tracked(t, new FileDisk(image)), borrowed = tracked(t, new FileDisk(image));
	const reason = new Error("host log callback failed");
	await assert.rejects(buildDisks([
		{ kind: "file", path: image }, { kind: "http", url: "unused", optional: true }, borrowed.disk,
	], { disks: { file: () => owned.disk, http: () => { throw new Error("optional disk unavailable"); } }, backends: {} }, {
		module, log: () => { throw reason; }, onDiskError() {},
	}), error => error === reason);
	assert.equal(owned.calls(), 1);
	assert.equal(borrowed.calls(), 0);
	assert.equal(fs.fstatSync(borrowed.disk.fd).size, 4 * B);
});

test("too many disk specs close every opened disk exactly once", async () => {
	const calls: number[] = [];
	const host = platform({ file: () => {
		const index = calls.push(0) - 1;
		return { size: B, read() {}, write() {}, close() { calls[index]!++; } };
	} });
	await assert.rejects(createKernelOn(host, {
		disks: Array.from({ length: MAX_DEVS + 1 }, () => ({ kind: "file" as const, path: "unused" })), vsock: false,
	}), /at most/);
	assert.deepEqual(calls, Array(MAX_DEVS + 1).fill(1));
});

test("successful startup transfers disk ownership until the instance exits", async t => {
	const image = file(t);
	const owned = tracked(t, new FileDisk(image)), borrowed = tracked(t, new FileDisk(image));
	t.mock.method(Kernel.prototype, "boot", function (this: Kernel) {
		this.onStage("start");
		return this.exited;
	});
	const vm = await createKernelOn(platform({ file: () => owned.disk }), {
		disks: [{ kind: "file", path: image }, borrowed.disk], vsock: false,
	});
	t.after(() => vm.stop());
	assert.equal(owned.calls(), 0);
	await vm.stop();
	await owned.closed;
	assert.equal(owned.calls(), 1);
	assert.equal(borrowed.calls(), 0);
});

test("closing an owned file snapshot releases its base descriptor", async t => {
	const disk = await openDisk(file(t), { snapshot: true });
	assert.ok(disk instanceof CowDisk);
	assert.ok(disk.base instanceof FileBase);
	const base = tracked(t, disk.base);
	await closeDisk(disk);
	assert.equal(base.calls(), 1);
	assert.throws(() => fs.fstatSync(base.disk.fd), { code: "EBADF" });
});

test("a failed store close still releases the disk's owned base", async () => {
	let bases = 0;
	const disk = Object.assign(new CowDisk(new ZeroBase(B)), {
		store: { async close() { throw new Error("store close failed"); } },
		base: Object.assign(new ZeroBase(B), { close() { bases++; } }),
	});
	await closeDisk(disk);
	assert.equal(bases, 1);
});

test("disk cleanup waits for an asynchronous close method", async () => {
	const closed = Promise.withResolvers<void>();
	let done = false;
	const cleanup = closeDisk({ size: B, read() {}, write() {}, ...{ close: () => closed.promise } }).then(() => { done = true; });
	await Promise.resolve();
	assert.equal(done, false);
	closed.resolve();
	await cleanup;
	assert.equal(done, true);
});

for (const route of ["wrapper", "invalid distro", "other disk failure"] as const) {
	test(`distro cleanup waits for asynchronous close: ${route}`, async t => {
		const head = new Uint8Array(B);
		if (route !== "invalid distro") {
			new DataView(head.buffer).setUint16(1024 + 0x38, 0xef53, true);
			head.set(new TextEncoder().encode("kwroot"), 1024 + 0x78);
		}
		const entered = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
		t.after(() => closed.resolve());
		let calls = 0, done = false;
		const disk = {
			size: B,
			read(off: number, views: Uint8Array[]) { for (const view of views) { view.set(head.subarray(off, off + view.length)); off += view.length; } },
			write() {},
			close() { calls++; entered.resolve(); return closed.promise; },
		};
		const registry: DeviceRegistry = { disks: { file: () => disk, http: () => { throw new Error("other disk failed"); } }, backends: {} };
		const ctx = { module, log() {}, onDiskError() {} };
		const cleanup = (route === "wrapper"
			? DistroDisk.open(disk).then(wrapper => closeDisk(wrapper))
			: route === "invalid distro"
				? assert.rejects(openDistro({ kind: "file", path: "unused" }, registry, ctx), /neither an erofs nor an ext4 image/)
				: assert.rejects(openDisks({ kind: "file", path: "unused" }, [{ kind: "http", url: "unused" }], registry, ctx), /other disk failed/)
		).then(() => { done = true; });
		await entered.promise;
		await nextTurn();
		assert.equal(done, false);
		closed.resolve();
		await cleanup;
		assert.equal(done, true);
		assert.equal(calls, 1);
	});
}

test("FileDisk.directRead: only a read-only image read through FileDisk's own read() names its descriptor; DirectBlocks counts failed reads too", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kwblk-test-"));
	const open: Array<InstanceType<typeof FileDisk>> = [];
	try {
		const file = path.join(dir, "img");
		fs.writeFileSync(file, new Uint8Array(4 * B));
		const disk = <T extends InstanceType<typeof FileDisk>>(d: T) => (open.push(d), d);
		const ro = disk(new FileDisk(file, { readOnly: true }));
		assert.deepEqual(ro.directRead(), { kind: "fd", fd: ro.fd });
		assert.equal(disk(new FileDisk(file)).directRead(), undefined, "writable: through CPU 0");
		// Other CPUs would read the file directly, past the subclass's read().
		class Shifted extends FileDisk {
			override read(off: number, views: Uint8Array[]): void {
				super.read(off + B, views);
			}
		}
		assert.equal(disk(new Shifted(file, { readOnly: true })).directRead(), undefined, "read() overridden");

		// A request in "kernel memory" (kwblk_req, block.ts): dev, op, sector, bytes, one segment.
		const ram = new GuestMemory([new WebAssembly.Memory({ initial: 1 })]);
		const dv = ram.data(0, 48);
		const req = (dev: number, op: number, sector: number, bytes: number) => {
			dv.setUint32(0, dev, true);
			dv.setUint32(4, op, true);
			dv.setBigUint64(8, BigInt(sector), true);
			dv.setBigUint64(16, BigInt(bytes), true);
			dv.setUint32(24, 1, true);
			dv.setBigUint64(32, 1024n, true);
			dv.setBigUint64(40, BigInt(bytes), true);
			return 0n;
		};
		const counters = new Float64Array(2), logs: string[] = [];
		const blocks = new DirectBlocks([{ dev: 0, size: 4 * B, spec: { kind: "fd", fd: -1 } }], () => () => { throw new Error("EIO"); }, counters);
		const submit = (r: bigint) => blocks.submit(ram, r, (m) => logs.push(m));
		assert.equal(submit(req(1, 0, 0, B)), SUBMIT_DEFER, "a disk this CPU cannot read");
		assert.equal(submit(req(0, 1, 0, B)), SUBMIT_DEFER, "a write");
		assert.equal(submit(req(0, 0, 4 * B / 512, B)), -5, "past the end: -EIO");
		assert.deepEqual([...counters], [0, 0]);
		assert.equal(submit(req(0, 0, 0, B)), -5, "the read fails: -EIO");
		assert.deepEqual([...counters], [1, B], "counted as CPU 0's host counts its own");
		assert.equal(logs.length, 1);
	} finally {
		for (const d of open) d.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
