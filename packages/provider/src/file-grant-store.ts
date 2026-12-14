interface Grant { readonly expiresAt: number }
interface Entry<T> { readonly key: string; readonly value: T; index: number }

/** Token lookup with indexed expiry. Issuance never walks the existing grants. */
export class FileGrantStore<T extends Grant> {
  readonly #entries = new Map<string, Entry<T>>();
  readonly #expiry: Entry<T>[] = [];
  #timer: NodeJS.Timeout | undefined;

  get size() { return this.#entries.size; }

  get(key: string) { return this.#entries.get(key)?.value; }

  set(key: string, value: T) {
    const first = this.#expiry[0];
    const previous = this.#entries.get(key);
    if (previous) this.#remove(previous);
    const entry = { key, value, index: this.#expiry.length };
    this.#entries.set(key, entry);
    this.#expiry.push(entry);
    this.#up(entry.index);
    if (first !== this.#expiry[0]) this.#schedule();
  }

  delete(key: string) {
    const entry = this.#entries.get(key);
    if (!entry) return false;
    const first = entry === this.#expiry[0];
    this.#remove(entry);
    if (first) this.#schedule();
    return true;
  }

  clear() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#entries.clear();
    this.#expiry.length = 0;
  }

  *[Symbol.iterator]() {
    for (const [key, entry] of this.#entries) yield [key, entry.value] as const;
  }

  #swap(left: number, right: number) {
    const a = this.#expiry[left]!, b = this.#expiry[right]!;
    this.#expiry[left] = b;
    this.#expiry[right] = a;
    a.index = right;
    b.index = left;
  }

  #up(index: number) {
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      if (this.#expiry[parent]!.value.expiresAt <= this.#expiry[index]!.value.expiresAt) break;
      this.#swap(parent, index);
      index = parent;
    }
    return index;
  }

  #down(index: number) {
    for (;;) {
      let child = 2 * index + 1;
      if (child >= this.#expiry.length) return;
      if (child + 1 < this.#expiry.length && this.#expiry[child + 1]!.value.expiresAt < this.#expiry[child]!.value.expiresAt) child++;
      if (this.#expiry[index]!.value.expiresAt <= this.#expiry[child]!.value.expiresAt) return;
      this.#swap(index, child);
      index = child;
    }
  }

  #remove(entry: Entry<T>) {
    const last = this.#expiry.pop()!;
    this.#entries.delete(entry.key);
    if (last === entry) return;
    this.#expiry[entry.index] = last;
    last.index = entry.index;
    this.#down(this.#up(last.index));
  }

  #schedule() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const first = this.#expiry[0];
    if (!first) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      const now = Date.now();
      // Yield between large expiry cohorts. Mount admission checks the grant's deadline even before cleanup.
      for (let remaining = 256; remaining > 0; remaining--) {
        const entry = this.#expiry[0];
        if (!entry || entry.value.expiresAt > now) break;
        this.#remove(entry);
      }
      this.#schedule();
    }, Math.min(0x7fffffff, Math.max(1, first.value.expiresAt - Date.now()))).unref();
  }
}
