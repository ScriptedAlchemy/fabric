// SPDX-License-Identifier: MIT
// Fixed-size Wasm banks form one physical address space in the guest.
export const WASM_PAGE_BYTES = 65536;
export const BANK_PAGES = 262144;

export function bankPages(memoryMiB: number): number[] {
	const pages = Math.ceil(memoryMiB * 16);
	if (!Number.isSafeInteger(pages * WASM_PAGE_BYTES) || pages <= 0) throw new RangeError("memoryMiB must specify a positive, finite size");
	return Array.from({ length: Math.ceil(pages / BANK_PAGES) }, (_, i) => Math.min(BANK_PAGES, pages - i * BANK_PAGES));
}

export class GuestMemory {
	readonly banks: readonly WebAssembly.Memory[];
	readonly byteLength: number;
	readonly pages: number[];
	readonly imports: Record<string, WebAssembly.Memory> = {};
	readonly #stride: number;

	constructor(banks: readonly WebAssembly.Memory[]) {
		if (!banks.length) throw new RangeError("guest RAM requires a first bank");
		this.banks = banks;
		this.pages = banks.map(bank => bank.buffer.byteLength / WASM_PAGE_BYTES);
		this.#stride = banks[0]!.buffer.byteLength;
		this.byteLength = this.pages.reduce((n, p) => n + p * WASM_PAGE_BYTES, 0);
		if (banks.length > 1) {
			if (banks.some((b, i) => !b.buffer.byteLength || b.buffer.byteLength > this.#stride || (i < banks.length - 1 && b.buffer.byteLength !== this.#stride)))
				throw new RangeError("guest RAM banks must be equally sized, except for a shorter final bank");
			for (let i = 1; i < banks.length; i++) this.imports[String(i)] = banks[i]!;
			this.imports.scratch = new WebAssembly.Memory({ initial: 1n, maximum: 1n, address: "i64" } as unknown as WebAssembly.MemoryDescriptor);
		}
	}

	#check(addr: number, length: number): void {
		if (!Number.isSafeInteger(addr) || !Number.isSafeInteger(length) || addr < 0 || length < 0 || addr > this.byteLength - length)
			throw new RangeError(`guest RAM range ${addr}+${length} exceeds ${this.byteLength} bytes`);
	}

	/** Live segments, including for a range crossing a bank boundary. */
	segments(addr: number, length: number): Uint8Array[] {
		this.#check(addr, length);
		const parts: Uint8Array[] = [];
		while (length) {
			const bank = this.banks[Math.floor(addr / this.#stride)]!;
			const offset = addr % this.#stride, size = Math.min(length, bank.buffer.byteLength - offset);
			parts.push(new Uint8Array(bank.buffer, offset, size));
			addr += size;
			length -= size;
		}
		return parts;
	}

	/** A view for reads in one bank, a copy for reads spanning several. */
	read(addr: number, length: number): Uint8Array {
		this.#check(addr, length);
		const offset = addr % this.#stride;
		if (length && length <= this.#stride - offset) return new Uint8Array(this.banks[Math.floor(addr / this.#stride)]!.buffer, offset, length);
		const data = new Uint8Array(length);
		let i = 0;
		for (const part of this.segments(addr, length)) {
			data.set(part, i);
			i += part.length;
		}
		return data;
	}

	/** Read a packed guest structure, including one spanning banks. */
	data(addr: number, length: number): DataView {
		const bytes = this.read(addr, length);
		return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}

	updateData<T>(addr: number, length: number, fn: (view: DataView) => T): T {
		return this.update(addr, length, bytes => fn(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)));
	}

	write(addr: number, data: Uint8Array): void {
		let i = 0;
		for (const part of this.segments(addr, data.length)) {
			part.set(data.subarray(i, i + part.length));
			i += part.length;
		}
	}

	update<T>(addr: number, length: number, fn: (bytes: Uint8Array) => T): T {
		const bytes = this.read(addr, length);
		const value = fn(bytes);
		if (length > this.#stride - (addr % this.#stride)) this.write(addr, bytes);
		return value;
	}
}

const layouts = new WeakMap<WebAssembly.Memory, GuestMemory>();

export function registerMemoryBanks(banks: readonly WebAssembly.Memory[]): GuestMemory {
	const layout = new GuestMemory(banks);
	layouts.set(banks[0]!, layout);
	return layout;
}

export function guestMemory(memory: WebAssembly.Memory): GuestMemory {
	const layout = layouts.get(memory);
	return layout && (layout.banks.length > 1 || layout.byteLength === memory.buffer.byteLength) ? layout : registerMemoryBanks([memory]);
}
