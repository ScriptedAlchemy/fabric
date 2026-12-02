import { remoteBase } from "#unkernel-fabric";
import { connect } from "./fabric/client.mjs";

export function endpoint() {
  const url = new URL(__UNKERNEL_PROVIDER_URL__, remoteBase());
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("A compute provider needs an HTTP(S) endpoint");
  }
  return url;
}

export async function open(credentialFor) {
  const url = endpoint();
  return connect(url, { token: await credentialFor(url.origin) });
}
