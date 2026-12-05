import { openPeer } from "../../lab/federation/fabric/transport.mjs";

const pending = new Map();
let peer;
process.on("message", async ({ channel, value, close }) => {
  if (close) {
    await peer.close();
    process.disconnect();
  } else {
    pending.get(channel)(value);
    pending.delete(channel);
  }
});

peer = await openPeer("secondary", { kind: "auto", directory: process.argv[2], rdma: false,
  exchange(channel, value) {
    return new Promise(resolve => {
      pending.set(channel, resolve);
      process.send({ channel, value });
    });
  },
});
process.send({ ready: true }, peer.paging, { keepOpen: true });
