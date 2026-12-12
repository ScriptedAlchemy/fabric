import assert from "node:assert/strict";
import { decodePeerFilesystemPage, encodePeerPath, peerOperation } from "@fabric/contract/peer";
import { peerCommands } from "../../packages/peer/src/commands.ts";

export async function checkDirectoryCancellation(post, scope, otherScope, pageCount) {
  const request = Buffer.from(encodePeerPath("readdir", ["/many"]));
  const frames = { signal: new AbortController().signal };
  const ordinary = peerCommands(frames, { onCommand() {}, command: post });
  const baseline = pageCount?.();
  const expected = await ordinary.filesystem(scope, request, frames.signal, peerOperation.path);
  if (pageCount) assert.equal(pageCount(), baseline);
  for (const point of ["first", "continuation", "between", "last"]) {
    const controller = new AbortController();
    const entered = Promise.withResolvers(), resume = Promise.withResolvers(), retired = Promise.withResolvers();
    const reason = new Error(`abort ${point} page`);
    let releases = 0, continuations = 0, finalPage = false, lastTicket;
    const { filesystem } = peerCommands(frames, {
      onCommand() {},
      command(operation, stream, ticket, body, output) {
        if (operation === peerOperation.filesystemPageRelease) {
          releases++;
          const releasing = post(operation, stream, ticket, body, output);
          void releasing.then(retired.resolve, retired.reject);
          return releasing;
        }
        if (ticket && point === "between") {
          entered.resolve();
          controller.abort(reason);
          throw Object.assign(new Error("No send credit"), { errno: 11 });
        }
        if (ticket) continuations++;
        const pending = post(operation, stream, ticket, body, output);
        if ((point === "first" && !ticket) || ((point === "continuation" || point === "last") && ticket)) {
          return pending.then(async length => {
            const page = decodePeerFilesystemPage(output.subarray(0, length));
            if (point === "last" && page.ticket) return length;
            finalPage = !page.ticket;
            lastTicket = ticket;
            entered.resolve();
            await resume.promise;
            return length;
          }, error => { entered.reject(error); throw error; });
        }
        return pending;
      },
    });
    const listing = filesystem(scope, request, controller.signal, peerOperation.path);
    const rejected = assert.rejects(listing, error => error === reason);
    await Promise.race([entered.promise, listing.then(() => assert.fail(`listing escaped the ${point} gate`), () => entered.promise)]);
    assert.equal(finalPage, point === "last", "only the last-page race consumes the ticket at the owner");
    if (pageCount) assert.equal(pageCount(), finalPage ? baseline : baseline + 1, point);
    controller.abort(reason);
    await rejected;
    if (point !== "between") assert.equal(releases, 0, "nothing releases a page before its reply is known");
    resume.resolve();
    if (!finalPage) await retired.promise;
    else {
      assert.ok(continuations > 1);
      // The last page already retired the ticket. A duplicate release is harmless.
      await post(peerOperation.filesystemPageRelease, scope, lastTicket, Buffer.alloc(0), Buffer.alloc(0));
    }
    assert.equal(releases, finalPage ? 0 : 1, point);
    if (pageCount) assert.equal(pageCount(), baseline, point);
    for (const stream of [scope, otherScope]) {
      assert.deepEqual(await ordinary.filesystem(stream, request, frames.signal, peerOperation.path), expected);
      if (pageCount) assert.equal(pageCount(), baseline, `mount ${stream} resumed after ${point}`);
    }
  }
}
