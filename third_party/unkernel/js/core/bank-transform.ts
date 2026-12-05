// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
// Lower Unkernel's single memory64 address space to indexed Wasm memories.
// Original function, table and global indices stay stable, including those
// published in exports, custom sections, JIT tables and start functions.
import { BankHelpers, I64, i64, uleb } from "./bank-transform-ops.ts";
import type { Helper } from "./bank-transform-ops.ts";
import { moduleSections } from "./kremap.ts";

class Reader {
	bytes: Uint8Array;
	at = 0;
	constructor(bytes: Uint8Array) { this.bytes = bytes; }
	byte() {
		if (this.at >= this.bytes.length) throw new Error("Truncated Wasm module in memory banking");
		return this.bytes[this.at++]!;
	}
	u() {
		let value = 0, scale = 1, byte: number;
		do {
			byte = this.byte();
			value += (byte & 127) * scale;
			scale *= 128;
		} while (byte & 128);
		if (!Number.isSafeInteger(value)) throw new Error("Wasm index exceeds safe integer range");
		return value;
	}
	integer(signed: boolean) {
		let value = 0n, shift = 0n, byte: number;
		do {
			byte = this.byte();
			value |= BigInt(byte & 127) << shift;
			shift += 7n;
		} while (byte & 128);
		return signed && (byte & 64) ? value - (1n << shift) : value;
	}
	skipLeb() { while (this.byte() & 128) {} }
	skip(n: number) {
		this.at += n;
		if (this.at > this.bytes.length) throw new Error("Truncated immediate in banked Wasm module");
	}
	valtype() {
		const type = this.byte();
		if (type === 0x63 || type === 0x64) this.skipLeb();
	}
	zero() { if (this.u() !== 0) throw new Error("Expected one logical Wasm memory before banking"); }
}

type Bytes = readonly number[] | Uint8Array;
class Writer {
	buf = new Uint8Array(256);
	n = 0;
	write(...parts: Bytes[]) {
		for (const part of parts) {
			if (this.n + part.length > this.buf.length) {
				const next = new Uint8Array(Math.max(this.n + part.length, this.buf.length * 2));
				next.set(this.buf.subarray(0, this.n));
				this.buf = next;
			}
			this.buf.set(part, this.n);
			this.n += part.length;
		}
	}
	bytes() { return this.buf.subarray(0, this.n); }
}

const name = (s: string) => [s.length, ...Array.from(s, c => c.charCodeAt(0))];
const section = (out: Writer, id: number, bytes: Uint8Array) => out.write([id, ...uleb(bytes.length)], bytes);

function bankImports(input: Uint8Array, sizes: readonly number[]) {
	const r = new Reader(input), out = new Writer(), count = r.u();
	let functions = 0, memoryFlags = 0;
	out.write(uleb(count + sizes.length));
	for (let i = 0; i < count; i++) {
		const start = r.at;
		r.skip(r.u()); r.skip(r.u());
		const kind = r.byte(), desc = r.at;
		switch (kind) {
		case 0: r.u(); functions++; break;
		case 1: {
			r.valtype();
			const flags = r.u();
			r.skipLeb();
			if (flags & 1) r.skipLeb();
			break;
		}
		case 2: {
			const flags = r.u(), minimum = r.u();
			if (flags & 1) r.skipLeb();
			if (memoryFlags || !(flags & 4) || (flags & ~7)) throw new Error("Banking requires exactly one imported memory64");
			if (minimum > sizes.reduce((a, b) => a + b, 0)) throw new Error("Banked RAM below module minimum");
			memoryFlags = flags | 1;
			out.write(input.subarray(start, desc), [memoryFlags, ...uleb(sizes[0]!), ...uleb(sizes[0]!)]);
			continue;
		}
		case 3: r.valtype(); r.skip(1); break;
		case 4: r.u(); r.u(); break;
		default: throw new Error("Unsupported banked module import kind " + kind);
		}
		out.write(input.subarray(start, r.at));
	}
	if (!memoryFlags) throw new Error("Banking requires an imported memory64");
	for (let i = 1; i <= sizes.length; i++) {
		const scratch = i === sizes.length, pages = scratch ? 1 : sizes[i]!;
		out.write(name("unkernel_banks"), name(scratch ? "scratch" : String(i)), [2, scratch ? 5 : memoryFlags, ...uleb(pages), ...uleb(pages)]);
	}
	return { bytes: out.bytes(), functions };
}

function bankData(input: Uint8Array, layout: BankHelpers) {
	const r = new Reader(input), entries = new Writer(), map: number[] = [];
	const count = r.u();
	let nextIndex = 0;
	for (let i = 0; i < count; i++) {
		map.push(nextIndex);
		const start = r.at, kind = r.u();
		if (kind === 1) {
			r.skip(r.u());
			entries.write(input.subarray(start, r.at));
			nextIndex++;
			continue;
		}
		if (kind === 2) r.zero();
		if (kind !== 0 && kind !== 2) throw new Error("Unknown Wasm data segment kind " + kind);
		if (r.byte() !== 0x42) throw new Error("Banking active data requires a constant memory64 offset");
		const address = BigInt.asUintN(64, r.integer(true));
		if (r.byte() !== 0x0b) throw new Error("Banking active data requires a constant memory64 offset");
		let remaining = r.u();
		if (address + BigInt(remaining) > BigInt(layout.total)) throw new Error("Active data exceeds banked RAM");
		let ptr = Number(address);
		do {
			const bank = Math.min(Math.floor(ptr / layout.span), layout.sizes.length - 1);
			const local = ptr - bank * layout.span;
			const n = Math.min(remaining, layout.sizes[bank]! * 65536 - local);
			entries.write([2, ...uleb(bank), ...i64(local), 0x0b, ...uleb(n)], input.subarray(r.at, r.at + n));
			r.skip(n);
			ptr += n;
			remaining -= n;
			nextIndex++;
		} while (remaining);
	}
	const out = new Writer();
	out.write(uleb(nextIndex), entries.bytes());
	return { bytes: out.bytes(), map, count: nextIndex };
}

// Immediates of non-memory instructions emitted by clang, Zig and Unkernel's
// guest JIT. Never guess the size of an unfamiliar prefixed instruction.
function ordinary(r: Reader, op: number, sub: number) {
	if (op <= 1 || op === 5 || op === 0x0b || op === 0x0f || op === 0x1a || op === 0x1b ||
		(op >= 0x45 && op <= 0xc4) || op === 0xd1 || op === 0xd3 || op === 0xd4) return;
	if ((op >= 0x02 && op <= 0x04) || op === 0x0c || op === 0x0d || op === 0x10 || op === 0x12 ||
		op === 0x14 || op === 0x15 || (op >= 0x20 && op <= 0x26) || op === 0x41 || op === 0x42 ||
		op === 0xd0 || op === 0xd2 || op === 0xd5 || op === 0xd6) { r.skipLeb(); return; }
	if (op === 0x11 || op === 0x13) { r.skipLeb(); r.skipLeb(); return; }
	if (op === 0x0e) { const n = r.u(); for (let i = 0; i <= n; i++) r.skipLeb(); return; }
	if (op === 0x1c) { const n = r.u(); for (let i = 0; i < n; i++) r.valtype(); return; }
	if (op === 0x43 || op === 0x44) { r.skip(op === 0x43 ? 4 : 8); return; }
	if (op === 0xfd) {
		if (sub === 12 || sub === 13) r.skip(16);
		else if (sub >= 0x15 && sub <= 0x22) r.skip(1);
		else if (sub > 0x113) throw new Error("Unsupported banked SIMD instruction " + sub);
		return;
	}
	if (op === 0xfe && sub === 3) { r.skip(1); return; }
	if (op === 0xfc) {
		if (sub <= 7) return;
		if (sub === 12 || sub === 14) { r.skipLeb(); r.skipLeb(); return; }
		if (sub === 13 || (sub >= 15 && sub <= 17)) { r.skipLeb(); return; }
	}
	throw new Error("Unsupported Wasm instruction for memory banking: 0x" + op.toString(16) + "/" + sub);
}

/** Bank the kernel or a JIT module. Each bank is a fixed-size shared
 * memory64 when the original was shared. Scratch is private to its worker. */
export function bankModuleBytes(input: Uint8Array, sizesPages: readonly number[]): Uint8Array<ArrayBuffer> {
	const span = sizesPages[0]!;
	if (sizesPages.length < 2 || !Number.isInteger(span) || span < 1 || span > 262144 || (span & (span - 1)) ||
		sizesPages.some((s, i) => !Number.isInteger(s) || s < 1 || s > span || (i < sizesPages.length - 1 && s !== span))) {
		throw new Error("Invalid Wasm memory bank page counts");
	}
	const layout = new BankHelpers(sizesPages), sections = moduleSections(input);
	const payload = (id: number) => {
		const sec = sections.find(s => s[0] === id);
		return sec ? input.subarray(sec[2], sec[3]) : Uint8Array.of(0);
	};
	if (new Reader(payload(5)).u()) throw new Error("Banking requires an imported memory64");
	const imports = bankImports(payload(2), sizesPages);
	const data = bankData(payload(11), layout);
	const originalTypes = payload(1), typeReader = new Reader(originalTypes), typeCount = typeReader.u();
	const originalFuncs = payload(3), funcReader = new Reader(originalFuncs), funcCount = funcReader.u();
	const code = new Writer(), r = new Reader(payload(10)), codeCount = r.u();
	if (funcCount !== codeCount) throw new Error("Wasm function/code count mismatch");
	const helpers: Helper[] = [], byKey = new Map<string, number>();
	const call = (key: string, create: () => Helper) => {
		let id = byKey.get(key);
		if (id === undefined) {
			id = imports.functions + funcCount + helpers.length;
			helpers.push(create());
			byKey.set(key, id);
		}
		return [0x10, ...uleb(id)];
	};
	const body = new Writer(), totalPages = layout.total / 65536;
	for (let i = 0; i < codeCount; i++) {
		const size = r.u(), end = r.at + size;
		let raw = r.at;
		const groups = r.u();
		for (let j = 0; j < groups; j++) { r.u(); r.valtype(); }
		body.n = 0;
		while (r.at < end) {
			const start = r.at, op = r.byte();
			const sub = op === 0xfc || op === 0xfd || op === 0xfe ? r.u() : -1;
			let replacement: number[];
			if ((op >= 0x28 && op <= 0x3e) || (op === 0xfd && (sub <= 11 || (sub >= 0x54 && sub <= 0x5d))) ||
				(op === 0xfe && sub !== 3)) {
				const align = r.u();
				if (align & 0x40) r.zero();
				const offset = r.integer(false);
				const lane = op === 0xfd && sub >= 0x54 && sub <= 0x5b ? r.byte() : -1;
				replacement = [...i64(offset), ...call([op, sub, lane].join("/"), () => layout.access(op, sub, lane))];
			} else if (op === 0x3f || op === 0x40) {
				r.zero();
				replacement = op === 0x3f ? i64(totalPages) :
					[0x50, 0x04, I64, ...i64(totalPages), 0x05, ...i64(-1), 0x0b];
			} else if (op === 0xfc && sub >= 8 && sub <= 11) {
				const segment = sub <= 9 ? data.map[r.u()] : 0;
				if (segment === undefined) throw new Error("Missing data segment in banked module");
				if (sub === 9) replacement = [0xfc, 9, ...uleb(segment)];
				else {
					r.zero();
					if (sub === 10) r.zero();
					replacement = call([op, sub, segment].join("/"), () => layout.bulk(sub, segment));
				}
			} else { ordinary(r, op, sub); continue; }
			body.write(r.bytes.subarray(raw, start), replacement);
			raw = r.at;
		}
		if (r.at !== end) throw new Error("Misaligned function boundary in banked Wasm module");
		body.write(r.bytes.subarray(raw, end));
		code.write(uleb(body.n), body.bytes());
	}
	const types = new Writer(), funcs = new Writer(), bodies = new Writer();
	types.write(uleb(typeCount + helpers.length), originalTypes.subarray(typeReader.at));
	funcs.write(uleb(funcCount + helpers.length), originalFuncs.subarray(funcReader.at));
	bodies.write(uleb(funcCount + helpers.length), code.bytes());
	for (const [i, helper] of helpers.entries()) {
		types.write([0x60, ...uleb(helper.params.length), ...helper.params, ...(helper.result ? [1, helper.result] : [0])]);
		funcs.write(uleb(typeCount + i));
		body.n = 0;
		body.write(uleb(helper.locals.length), helper.locals.flatMap(t => [1, t]), helper.code, [0x0b]);
		bodies.write(uleb(body.n), body.bytes());
	}
	const replaced = new Map<number, Uint8Array>([[1, types.bytes()], [2, imports.bytes], [3, funcs.bytes()],
		[10, bodies.bytes()], [11, data.bytes], [12, Uint8Array.from(uleb(data.count))]]);
	const result = new Writer();
	result.write(input.subarray(0, 8));
	for (const [id, start, , end] of sections) {
		const bytes = replaced.get(id);
		if (bytes) section(result, id, bytes);
		else result.write(input.subarray(start, end));
	}
	const marker = new Writer();
	marker.write(name("unkernel.banks"));
	for (const pages of sizesPages) marker.write([pages & 255, pages >>> 8 & 255, pages >>> 16 & 255, pages >>> 24]);
	section(result, 0, marker.bytes());
	return result.bytes();
}
