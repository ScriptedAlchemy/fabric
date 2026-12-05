// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
// Emit Wasm helpers used by the banked memory64 module rewriter. Keeping accesses
// in Wasm preserves atomic wait queues, floating-point payloads and SIMD lanes.
export const I32 = 0x7f, I64 = 0x7e, F32 = 0x7d, F64 = 0x7c, V128 = 0x7b;
const VOID = 0x40;
export const uleb = (value: number): number[] => {
	const bytes = [];
	do {
		const digit = value % 128;
		value = Math.floor(value / 128);
		bytes.push(digit | (value ? 128 : 0));
	} while (value);
	return bytes;
};

export function i64(value: number | bigint): number[] {
	let v = BigInt.asIntN(64, BigInt(value));
	const bytes = [0x42];
	for (;;) {
		const digit = Number(v & 127n);
		v >>= 7n;
		if (v === (digit & 64 ? -1n : 0n)) return [...bytes, digit];
		bytes.push(digit | 128);
	}
}

const get = (id: number) => [0x20, ...uleb(id)];
const set = (id: number) => [0x21, ...uleb(id)];
const trapIf = [0x04, VOID, 0x00, 0x0b];
const bulk = (sub: number, ...args: number[]) => [0xfc, sub, ...args.flatMap(uleb)];
const copy = (dst: number, src: number) => bulk(10, dst, src);
const localAddr = (id: number, start: number) => start ? [...get(id), ...i64(start), 0x7d] : get(id);
const minimum = (local: number, upper: number[]) => [
	...upper, ...get(local), 0x54, 0x04, VOID, ...upper, ...set(local), 0x0b,
];

export interface Helper {
	params: number[];
	result?: number;
	locals: number[];
	code: number[];
}

interface Access {
	width: number;
	args: number[];
	result?: number;
	atomic?: boolean;
	store?: boolean;
}

const scalarTypes = [I32, I64, F32, F64, I32, I32, I32, I32, I64, I64, I64, I64, I64, I64, I32, I64, F32, F64, I32, I32, I64, I64, I64];
const scalarWidths = [4, 8, 4, 8, 1, 1, 2, 2, 1, 1, 2, 2, 4, 4, 4, 8, 4, 8, 1, 2, 1, 2, 4];

function access(op: number, sub: number): Access {
	if (op === 0xfe) {
		if (sub <= 2) return {
			width: sub === 2 ? 8 : 4, args: [[I32], [I32, I64], [I64, I64]][sub]!, result: I32, atomic: true,
		};
		if (sub < 0x10 || sub > 0x4e) throw new Error('Unsupported banked atomic instruction ' + sub);
		const lane = (sub - 0x10) % 7, group = Math.floor((sub - 0x10) / 7);
		const type = [I32, I64, I32, I32, I64, I64, I64][lane]!;
		return {
			width: [4, 8, 1, 2, 1, 2, 4][lane]!, atomic: true,
			args: group === 0 ? [] : group === 8 ? [type, type] : [type], result: group === 1 ? undefined : type,
		};
	}
	if (op === 0xfd) {
		const lane = sub >= 0x54 && sub <= 0x5b;
		const width = lane ? 2 ** ((sub - 0x54) % 4) : sub === 0x5c ? 4 : sub === 0x5d ? 8 :
			[16, 8, 8, 8, 8, 8, 8, 1, 2, 4, 8, 16][sub]!;
		const store = sub === 11 || (sub >= 0x58 && sub <= 0x5b);
		return { width, args: store || lane ? [V128] : [], result: store ? undefined : V128, store };
	}
	const kind = op - 0x28, type = scalarTypes[kind]!, store = op >= 0x36;
	return { width: scalarWidths[kind]!, args: store ? [type] : [], result: store ? undefined : type, store };
}

export class BankHelpers {
	readonly sizes: readonly number[];
	readonly span: number;
	readonly total: number;

	constructor(sizes: readonly number[]) {
		this.sizes = sizes;
		this.span = sizes[0]! * 65536;
		this.total = sizes.reduce((sum, pages) => sum + pages * 65536, 0);
	}

	// Each leaf returns the same Wasm type. Select by address so the common
	// low-bank case needs just one comparison with two memories.
	select(address: number, result: number, leaf: (bank: number) => number[], lo = 0, hi = this.sizes.length): number[] {
		if (lo + 1 === hi) return leaf(lo);
		const mid = Math.floor((lo + hi) / 2);
		return [...get(address), ...i64(this.span * mid), 0x54, 0x04, result,
			...this.select(address, result, leaf, lo, mid), 0x05, ...this.select(address, result, leaf, mid, hi), 0x0b];
	}

	access(op: number, sub: number, lane: number): Helper {
		const { width, args, result, atomic, store } = access(op, sub);
		const offset = 1 + args.length, ea = offset + 1;
		const insn = (bank: number) => [
			op, ...(op === 0xfd || op === 0xfe ? uleb(sub) : []),
			...(bank ? [0x40 | (atomic ? Math.log2(width) : 0), ...uleb(bank)] : [atomic ? Math.log2(width) : 0]),
			0, ...(lane >= 0 ? [lane] : []),
		];
		const operand = (addr: number[], bank: number) => [...addr, ...args.flatMap((_, i) => get(i + 1)), ...insn(bank)];
		const limit = this.total - width;
		const code = [
			// EA arithmetic is 65-bit in the memory64 spec. Check subtraction
			// before adding offset so an overflowing access cannot alias bank 0.
			...get(0), ...i64(limit), 0x56, ...trapIf,
			...get(offset), ...i64(limit), ...get(0), 0x7d, 0x56, ...trapIf,
			...get(0), ...get(offset), 0x7c, ...set(ea),
		];
		const firstBytes = ea + 1, scratch = this.sizes.length;
		code.push(...this.select(ea, result ?? VOID, bank => {
			const start = bank * this.span, local = localAddr(ea, start);
			const direct = operand(local, bank);
			if (width === 1 || atomic || bank + 1 === scratch) return direct;
			const end = start + this.span;
			const first = get(firstBytes), second = [...i64(width), ...first, 0x7d];
			const cross = store ? [
				...operand(i64(0), scratch),
				...local, ...i64(0), ...first, ...copy(bank, scratch),
				...i64(0), ...first, ...second, ...copy(bank + 1, scratch),
			] : [
				...i64(0), ...local, ...first, ...copy(scratch, bank),
				...first, ...i64(0), ...second, ...copy(scratch, bank + 1),
				...operand(i64(0), scratch),
			];
			return [...get(ea), ...i64(end - width), 0x58, 0x04, result ?? VOID, ...direct, 0x05,
				...i64(end), ...get(ea), 0x7d, ...set(firstBytes), ...cross, 0x0b];
		}));
		return { params: [I64, ...args, I64], result, locals: [I64, I64], code };
	}

	// Bulk instructions check even empty ranges and trap before touching any
	// bytes. Keep those semantics across banks, including overlapping copies.
	bulk(sub: number, data: number): Helper {
		const dest = 0, src = 1, len = 2, remaining = 3, chunk = 4, backward = 5, scratch = this.sizes.length;
		const init = sub === 8, copying = sub === 10;
		const params = [I64, copying ? I64 : I32, init ? I32 : I64];
		const bounds = (ptr: number) => [
			...get(ptr), ...i64(this.total), 0x56, ...trapIf,
			...get(remaining), ...i64(this.total), ...get(ptr), 0x7d, 0x56, ...trapIf,
		];
		const plus = (id: number, addend: number) => [...get(id), ...get(addend), 0x7c, ...set(id)];
		const minus = (id: number, delta: number) => [...get(id), ...get(delta), 0x7d, ...set(id)];
		const offset = (id: number) => [...get(id), ...i64(this.span - 1), 0x83];
		const room = (id: number) => [...i64(this.span), ...offset(id), 0x7d];
		const prevRoom = (id: number) => [...get(id), ...i64(1), 0x7d, ...i64(this.span - 1), 0x83, ...i64(1), 0x7c];
		const code = [...get(len), ...(init ? [0xad] : []), ...set(remaining), ...bounds(dest)];
		if (copying) {
			code.push(...bounds(src));
			// Delegate a same-bank copy directly to Wasm's memmove, including
			// copies greater than one scratch page.
			code.push(...this.select(dest, VOID, bank => {
				const start = bank * this.span, end = start + this.sizes[bank]! * 65536;
				return [...get(src), ...i64(start), 0x5a, ...get(src), ...get(remaining), 0x7c, ...i64(end), 0x58, 0x71,
					...get(dest), ...get(remaining), 0x7c, ...i64(end), 0x58, 0x71, 0x04, VOID,
					...localAddr(dest, start), ...localAddr(src, start), ...get(remaining), ...copy(bank, bank), 0x0f, 0x0b];
			}));
			code.push(...get(dest), ...get(src), 0x56, 0x22, backward, 0x04, VOID,
				...plus(dest, remaining), ...plus(src, remaining), 0x0b);
		}
		if (init) {
			// A zero-length memory.init probes the end of the source segment,
			// including its dropped state, before the first partial write.
			code.push(...get(src), 0xad, ...get(remaining), 0x7c, ...i64(0xffffffff), 0x56, ...trapIf,
				...i64(0), ...get(src), ...get(len), 0x6a, 0x41, 0, ...bulk(8, data, 0));
		}
		code.push(0x02, VOID, 0x03, VOID, ...get(remaining), 0x50, 0x0d, 1, ...get(remaining), ...set(chunk));
		if (copying) {
			code.push(...minimum(chunk, i64(65536)), ...get(backward), 0x04, VOID,
				...minimum(chunk, prevRoom(dest)), ...minimum(chunk, prevRoom(src)), ...minus(dest, chunk), ...minus(src, chunk),
				0x05, ...minimum(chunk, room(dest)), ...minimum(chunk, room(src)), 0x0b);
			code.push(...this.select(src, VOID, bank => [...i64(0), ...localAddr(src, bank * this.span), ...get(chunk), ...copy(scratch, bank)]));
		} else code.push(...minimum(chunk, room(dest)));
		code.push(...this.select(dest, VOID, bank => {
			const target = localAddr(dest, bank * this.span);
			if (init) return [...target, ...get(src), ...get(chunk), 0xa7, ...bulk(8, data, bank)];
			if (copying) return [...target, ...i64(0), ...get(chunk), ...copy(bank, scratch)];
			return [...target, ...get(src), ...get(chunk), ...bulk(11, bank)];
		}));
		if (copying) code.push(...get(backward), 0x45, 0x04, VOID, ...plus(dest, chunk), ...plus(src, chunk), 0x0b);
		else code.push(...plus(dest, chunk));
		if (init) code.push(...get(src), ...get(chunk), 0xa7, 0x6a, ...set(src));
		code.push(...minus(remaining, chunk), 0x0c, 0, 0x0b, 0x0b);
		return { params, locals: [I64, I64, I32], code };
	}
}
