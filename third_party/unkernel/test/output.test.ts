// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
import test from "node:test";
import assert from "node:assert/strict";
import { ConsoleOutput } from "../js/core/output.ts";

test("cancelling the console stream leaves output listeners running", async () => {
	const output = new ConsoleOutput();
	const heard: number[] = [];
	output.listen((bytes) => heard.push(...bytes));
	output.emit(Uint8Array.of(1));
	const reader = output.stream.getReader();
	assert.deepEqual(await reader.read(), { done: false, value: Uint8Array.of(1) });
	await reader.cancel();
	output.emit(Uint8Array.of(2));
	output.close();
	output.emit(Uint8Array.of(3));
	assert.deepEqual(heard, [1, 2, 3]);
	assert.deepEqual(await reader.read(), { done: true, value: undefined });
});

test("cancelling before the first read discards queued console bytes", async () => {
	const output = new ConsoleOutput();
	output.emit(Uint8Array.of(1));
	await output.stream.cancel();
	assert.doesNotThrow(() => output.emit(Uint8Array.of(2)));
	assert.deepEqual(await output.stream.getReader().read(), { done: true, value: undefined });
	output.close();
});

test("aborting a console pipe detaches only that stream consumer", async () => {
	const output = new ConsoleOutput();
	const heard: number[] = [];
	output.listen((bytes) => heard.push(...bytes));
	const abort = new AbortController();
	const reason = new Error("view closed");
	const pipe = output.stream.pipeTo(new WritableStream(), { signal: abort.signal });
	const ended = assert.rejects(pipe, (error) => error === reason);
	abort.abort(reason);
	await ended;
	output.emit(Uint8Array.of(7));
	assert.deepEqual(heard, [7]);
	output.close();
});

test("normal console completion drains queued bytes and tolerates late emissions", async () => {
	const output = new ConsoleOutput();
	output.emit(Uint8Array.of(1));
	const reader = output.stream.getReader();
	output.emit(Uint8Array.of(2));
	output.close();
	output.close();
	assert.doesNotThrow(() => output.emit(Uint8Array.of(3)));
	assert.deepEqual(await reader.read(), { done: false, value: Uint8Array.of(1) });
	assert.deepEqual(await reader.read(), { done: false, value: Uint8Array.of(2) });
	assert.deepEqual(await reader.read(), { done: true, value: undefined });
});
