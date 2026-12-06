# Enroll providers on a local network

Build the checkout first. Fabric uses OpenSSL to create the provider's TLS key and certificate on its first run. The default state directory is `~/.fabric`. Set `FABRIC_HOME` to use a different owner-only directory.

On the first provider, start the fabric. Keep the process running.

```sh
fabric up --fabric-name lab
```

On that provider, open another terminal and create an invite.

```sh
fabric invite --out lab.invite
```

Transfer the invite file privately to the second provider and set its file mode to `0600`. Run the following command there.

```sh
fabric join --invite-file lab.invite
```

Run `fabric ls` on either provider. Each ready entry has passed a TLS identity check and an authenticated capability and capacity probe. Create a fresh invite for each additional provider. Invites expire after ten minutes and can be used once.

## Grants and provider identity

A default invite permits guest jobs. Create the invite with `--workspace-commands` to allow host processes under the provider's user. The provider operator selects exported working directories with `--workspace NAME=DIR`. Grant workspace access only to operators trusted to run commands as that user.

Run `fabric revoke PROVIDER_ID` on the first provider. Revocation invalidates the member's previously issued grants for subsequent submissions and cancellations. Requests admitted before revocation may finish. Other members keep their grants. Redeeming a new invite from the same provider replaces its member credential and preserves its provider ID.

The ID is the SHA-256 digest of the TLS public key in SPKI format. The key stays in the provider's state directory. The authority stores member credential digests. Only the operating system user with access to the authority's local Unix socket can issue invites or revoke members.

## Restart and routed seeds

Use `fabric up` to restart the authority and `fabric join` to restart an enrolled provider. Pass its workspace options again. Providers publish their HTTPS addresses by IPv4 multicast on the local network. Multicast addresses are hints. The client checks the pinned key before sending a credential. For a routed network, give the authority a reachable fixed endpoint with `--listen IPv4:PORT --no-announce` before issuing invites. The invite carries the pinned address and identity together.

The authority checks member grants on every job admission and cancellation, including on joined providers. New requests fail closed when the authority is unavailable. A live registry keeps a previously verified workspace claim when its owner stops responding. A second claim makes the workspace ambiguous.

## Local verification

Run `node demos/fabric/membership.mjs` after building. The demo runs the membership CLI entry points in three separate loopback processes, checks late enrollment and restart, and executes a Wasm guest job. It also checks receipt identity across four local guest runs, which requires the native VM backend. Each provider uses temporary state and an ephemeral HTTPS port.
