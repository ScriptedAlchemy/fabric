import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { bytesPerMiB } from "@fabric/bench/speed";
import { pageWork, speedPageReadOffset } from "../src/speed-files.ts";

test("speed export samples only complete blocks, even when the bulk payload has an odd MiB size", () => {
  for (const payloadMiB of [1, 2, 3, 5, 127, 128]) {
    const exportBytes = Math.max(2, payloadMiB) * bytesPerMiB;
    for (const { size, requesters } of pageWork) {
      const reads = Math.min(256, Math.max(4, Math.ceil(payloadMiB * bytesPerMiB / size / requesters)));
      for (let index = 0; index < reads; index++) {
        const offset = speedPageReadOffset(payloadMiB, size, index);
        assert.equal(offset % size, 0);
        assert.ok(offset >= 0 && offset + size <= exportBytes, `${payloadMiB} MiB sample ${index} reaches EOF`);
      }
      const last = Math.floor(exportBytes / size) - 1;
      assert.equal(speedPageReadOffset(payloadMiB, size, last), last * size);
      assert.equal(speedPageReadOffset(payloadMiB, size, last + 1), 0);
    }
  }
});
