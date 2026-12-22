import { decodeJsonText, type JsonValue } from "@fabric/contract";
import { peerSmallBytes } from "@fabric/contract/peer";
import { ApplicationError } from "./errors.ts";

export function protocolError() {
  return new ApplicationError("guest-protocol", "Invalid guest service protocol frame.");
}

/** A frame may span writes. Bound its bytes before decoding or allocating a string. */
export function guestLines(receive: (frame: JsonValue) => void, maxBytes = peerSmallBytes) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const line = new Uint8Array(maxBytes);
  let filled = 0;
  return {
    get partial() { return filled !== 0; },
    write(chunk: Uint8Array) {
      let offset = 0;
      while (offset < chunk.byteLength) {
        const newline = chunk.indexOf(10, offset);
        const end = newline === -1 ? chunk.byteLength : newline;
        if (filled + end - offset > line.byteLength) throw protocolError();
        line.set(chunk.subarray(offset, end), filled);
        filled += end - offset;
        if (newline === -1) break;
        const parsed = decodeJsonText(decoder.decode(line.subarray(0, filled)), { maxBytes: line.byteLength });
        if (!parsed.ok) throw protocolError();
        filled = 0;
        receive(parsed.value);
        offset = end + 1;
      }
    },
  };
}
