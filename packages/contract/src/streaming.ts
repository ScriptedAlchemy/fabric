import { MAX_JSON_BYTES } from "./validation.ts";

export async function* readLines(body: AsyncIterable<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let buffered = "";
  let frameBytes = 0;

  function append(chunk: Uint8Array): void {
    if (frameBytes + chunk.length > MAX_JSON_BYTES) {
      throw new RangeError(`Line frame exceeds ${MAX_JSON_BYTES} UTF-8 bytes.`);
    }
    frameBytes += chunk.length;
    buffered += decoder.decode(chunk, { stream: true });
  }

  function line(): string {
    buffered += decoder.decode();
    const value = buffered.endsWith("\r") ? buffered.slice(0, -1) : buffered;
    buffered = "";
    frameBytes = 0;
    return value;
  }

  for await (const chunk of body) {
    let start = 0;
    for (let index = 0; index < chunk.length; index++) {
      if (chunk[index] !== 0x0a) continue;
      append(chunk.subarray(start, index));
      yield line();
      start = index + 1;
    }
    append(chunk.subarray(start));
  }

  buffered += decoder.decode();
  if (buffered.length > 0) yield buffered;
}
