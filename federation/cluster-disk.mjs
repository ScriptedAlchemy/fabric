import { FileDisk } from "unkernel";

export class ClusterFileDisk extends FileDisk {
  #scratch = new Uint8Array(0);

  #buffer(views) {
    const length = views.reduce((sum, view) => sum + view.byteLength, 0);
    if (length > this.#scratch.byteLength) this.#scratch = new Uint8Array(length);
    return this.#scratch.subarray(0, length);
  }

  // Kernel-mode file I/O cannot resolve user-mode-only userfaultfd faults.
  // Touch the coherent guest mapping in userspace on both sides of the syscall.
  read(offset, views) {
    const bytes = this.#buffer(views);
    super.read(offset, [bytes]);
    let pos = 0;
    for (const view of views) {
      view.set(bytes.subarray(pos, pos + view.byteLength));
      pos += view.byteLength;
    }
  }

  write(offset, views) {
    const bytes = this.#buffer(views);
    let pos = 0;
    for (const view of views) {
      bytes.set(view, pos);
      pos += view.byteLength;
    }
    super.write(offset, [bytes]);
  }
}
