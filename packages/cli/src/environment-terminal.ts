import { spawnSync } from "node:child_process";
import { Transform } from "node:stream";
import type { ReadStream, WriteStream } from "node:tty";

function dimensions(output: WriteStream) {
  const dimension = (value: number) => Math.max(1, Math.min(value, 65535));
  return [dimension(output.rows || 24), dimension(output.columns || 80)] as const;
}

/** Splits bytes into frames of one kind byte, a 32-bit big-endian length and at most 64 KiB of payload. */
export function* frames(kind: number, bytes: Uint8Array) {
  for (let at = 0; at < bytes.length; at += 65536) {
    const part = bytes.subarray(at, at + 65536);
    const frame = Buffer.allocUnsafe(5 + part.length);
    frame[0] = kind;
    frame.writeUInt32BE(part.length, 1);
    frame.set(part, 5);
    yield frame;
  }
}

export function shellTerminal(input: ReadStream, output: WriteStream, term: string) {
  const bytes = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      for (const frame of frames(1, chunk)) this.push(frame);
      done();
    },
  });
  const resize = () => {
    if (bytes.destroyed || bytes.writableEnded) return;
    const [rows, columns] = dimensions(output);
    const frame = Buffer.alloc(5);
    frame[0] = 2;
    frame.writeUInt16BE(rows, 1);
    frame.writeUInt16BE(columns, 3);
    bytes.push(frame);
  };
  const [rows, columns] = dimensions(output);
  const wasRaw = input.isRaw;
  const settings = spawnSync("stty", ["-g"], { stdio: [1, "pipe", "ignore"], encoding: "utf8" });
  const saved = settings.status === 0 ? settings.stdout.trim() : undefined;
  using setup = new DisposableStack();
  setup.defer(() => {
    try { input.setRawMode(wasRaw); }
    finally { if (saved) spawnSync("stty", [saved], { stdio: [1, "ignore", "ignore"] }); }
  });
  input.setRawMode(true);
  // The guest PTY has already applied its own newline conversion.
  if (saved) spawnSync("stty", ["-opost"], { stdio: [1, "ignore", "ignore"] });
  setup.defer(() => {
    output.off("resize", resize);
    input.unpipe(bytes);
    bytes.destroy();
    input.pause();
  });
  output.on("resize", resize);
  input.pipe(bytes);
  const terminal = setup.move();
  return {
    bytes,
    command: ["/run/fabric-span/agent", "terminal", String(rows), String(columns), term, "/bin/sh", "-i"],
    [Symbol.dispose]() { terminal.dispose(); },
  };
}
