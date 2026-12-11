// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
import test from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { setImmediate as turn } from "node:timers/promises";
import { Kernel } from "../js/core/kernel.ts";
import { decodeSnapshot, encodeSnapshot, SnapshotCommitError, type KernelSnapshot, type SnapshotOptions } from "../js/core/snapshot.ts";
import { STACK_DROPPED } from "../js/core/wasi.ts";

const CHUNK = 65536;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function snapshot(): KernelSnapshot {
	const memory = new Uint8Array(3 * CHUNK);
	memory[0] = 42;
	memory[2 * CHUNK + 7] = 9;
	return { version: 1, fingerprint: "test kernel", cpus: 2, memory64: false, memory, freeBytes: CHUNK,
		monotonicMs: 123, consoleSize: 0, input: Uint8Array.of(65, 66), disks: [], devices: {} };
}

// Keep the encoder's ordinary tiny fixture and change only a header field under test.
function headerParts(bytes: Uint8Array) {
	const at = 8; // KWSNAP1 followed by a newline
	const end = at + 4 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(at, true);
	return { at, end, header: JSON.parse(decoder.decode(bytes.subarray(at + 4, end))) };
}

function withHeader(bytes: Uint8Array, change: (header: Record<string, unknown>) => void): Uint8Array {
	const { at, end, header } = headerParts(bytes);
	change(header);
	const json = encoder.encode(JSON.stringify(header));
	const changed = new Uint8Array(at + 4 + json.length + bytes.length - end);
	changed.set(bytes.subarray(0, at));
	new DataView(changed.buffer).setUint32(at, json.length, true);
	changed.set(json, at + 4);
	changed.set(bytes.subarray(end), at + 4 + json.length);
	return changed;
}

test("snapshot encoding round-trips sparse memory and a view with a byte offset", () => {
	const original = snapshot();
	const encoded = encodeSnapshot(original);
	const backing = new Uint8Array(encoded.length + 9);
	backing.set(encoded, 5);
	assert.deepEqual(decodeSnapshot(backing.subarray(5, 5 + encoded.length)), original);
});

test("snapshot decoding keeps defaults for older headers", () => {
	const original = snapshot();
	const encoded = withHeader(encodeSnapshot(original), (header) => {
		delete header.cpus;
		delete header.freeBytes;
		delete header.disks;
		delete header.devices;
	});
	assert.deepEqual(decodeSnapshot(encoded), { ...original, cpus: 1, freeBytes: 0 });
});

test("snapshot decoding refuses incomplete header, input and memory extents", () => {
	const encoded = encodeSnapshot(snapshot());
	const { end, header } = headerParts(encoded);
	for (const length of [10, end - 1]) assert.throws(() => decodeSnapshot(encoded.subarray(0, length)), /snapshot header is incomplete/);
	assert.throws(() => decodeSnapshot(encoded.subarray(0, end + header.inputBytes - 1)), /snapshot input is incomplete/);
	for (const length of [end + header.inputBytes + 2, encoded.length - 1]) {
		assert.throws(() => decodeSnapshot(encoded.subarray(0, length)), /snapshot memory chunks are incomplete/);
	}
});

test("snapshot decoding validates sizes and chunk indices before copying memory", () => {
	const encoded = encodeSnapshot(snapshot());
	for (const field of ["memoryBytes", "inputBytes", "chunks"]) {
		for (const value of [-1, 0.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
			assert.throws(() => decodeSnapshot(withHeader(encoded, (header) => { header[field] = value; })), /invalid snapshot/);
		}
	}
	assert.throws(() => decodeSnapshot(withHeader(encoded, (header) => { header.memoryBytes = CHUNK + 1; })), /whole 64 KiB pages/);
	assert.throws(() => decodeSnapshot(withHeader(encoded, (header) => { header.chunks = 4; })), /more chunks than memory pages/);
	const { end, header } = headerParts(encoded);
	for (const index of [0, 3]) {
		const changed = encoded.slice();
		new DataView(changed.buffer).setUint32(end + header.inputBytes + 4 + CHUNK, index, true);
		assert.throws(() => decodeSnapshot(changed), /invalid snapshot chunk index/);
	}
	const extra = new Uint8Array(encoded.length + 1);
	extra.set(encoded);
	assert.throws(() => decodeSnapshot(extra), /trailing data/);
});

// No guest is booted: exercise the snapshot lifecycle at its consistent point with an empty module.
function kernel() {
	return new Kernel({ module: new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)), write() {}, log() {} });
}

function hold(k: Kernel, options: SnapshotOptions, durable: Promise<void>[] = []) {
	const done = Promise.withResolvers<KernelSnapshot>();
	void done.promise.catch(() => {});
	const operation = k.holdForCommit({ ...options, resolve: done.resolve, reject: done.reject, stop: true, commitTimeoutMs: 60_000 }, snapshot(), durable);
	void operation.catch(() => {});
	return { done: done.promise, operation };
}

test("stopping during disk sealing cancels the snapshot before invoking commit", async (t) => {
	const k = kernel();
	const disk = Promise.withResolvers<void>();
	let commits = 0;
	const pending = hold(k, { commit() { commits++; } }, [disk.promise]);
	t.after(async () => { disk.resolve(); k.stop(); await pending.operation.catch(() => {}); });
	k.stop({ reason: "disk wait cancelled" });
	await turn();
	assert.equal(k.snapshotHeld, false);
	assert.equal(k.heldDurable, null);
	assert.equal(commits, 0);
	await assert.rejects(pending.done, (error) => error instanceof SnapshotCommitError && !error.timedOut && error.cause === k.exitSignal.reason);
	await assert.rejects(pending.operation, (error) => error === STACK_DROPPED);
	disk.resolve();
	await turn();
	assert.equal(commits, 0, "late durability does not start a cancelled commit");
	assert.equal(getEventListeners(k.exitSignal, "abort").length, 0);
});

test("stopping during commit aborts its signal and unwinds the parked stack", async (t) => {
	const k = kernel();
	const started = Promise.withResolvers<AbortSignal>();
	const commit = Promise.withResolvers<void>();
	const pending = hold(k, { commit(_snapshot, signal) { started.resolve(signal); return commit.promise; } });
	t.after(async () => { commit.resolve(); k.stop(); await pending.operation.catch(() => {}); });
	const signal = await started.promise;
	k.stop({ reason: "commit cancelled" });
	await turn();
	assert.equal(signal.aborted, true);
	assert.equal(signal.reason, k.exitSignal.reason);
	assert.equal(k.snapshotHeld, false);
	await assert.rejects(pending.done, (error) => error instanceof SnapshotCommitError && !error.timedOut && error.cause === signal.reason);
	await assert.rejects(pending.operation, (error) => error === STACK_DROPPED);
	assert.equal(getEventListeners(k.exitSignal, "abort").length, 0);
});

test("an already-ended kernel never invokes the commit callback", async () => {
	const k = kernel();
	k.stop();
	await k.exited;
	const pending = hold(k, { commit() { assert.fail("commit after exit"); } });
	await assert.rejects(pending.done, SnapshotCommitError);
	await assert.rejects(pending.operation, (error) => error === STACK_DROPPED);
	assert.equal(getEventListeners(k.exitSignal, "abort").length, 0);
});

test("a continued snapshot removes its commit exit listener", async () => {
	const k = kernel();
	let signal: AbortSignal | undefined;
	const pending = hold(k, { commit(_snapshot, s) { signal = s; }, hold: () => "continue" });
	assert.equal(await pending.operation, 0);
	assert.equal((await pending.done).fingerprint, "test kernel");
	assert.equal(k.result, undefined);
	assert.equal(getEventListeners(k.exitSignal, "abort").length, 0);
	k.stop();
	await k.exited;
	assert.equal(signal!.aborted, false, "a completed commit is no longer tied to the kernel");
});

test("a successfully committed hold still resolves its snapshot when stopped", async () => {
	const k = kernel();
	const held = Promise.withResolvers<AbortSignal>();
	const pending = hold(k, { commit() {}, hold(_snapshot, signal) { held.resolve(signal); return new Promise(() => {}); } });
	const signal = await held.promise;
	k.stop();
	assert.equal((await pending.done).fingerprint, "test kernel");
	await assert.rejects(pending.operation, (error) => error === STACK_DROPPED);
	assert.equal(signal.aborted, true);
	assert.equal(getEventListeners(k.exitSignal, "abort").length, 0);
});
