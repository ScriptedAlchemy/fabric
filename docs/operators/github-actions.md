# Run GitHub Actions on Fabric

Use `fabric actions` to give GitHub one disposable Linux runner per job. GitHub handles workflow scheduling, logs, cancellations and job results. Fabric boots the official runner in a native VM. With [Span](../span.md), one job gets two guests with a shared workspace. A workflow can send selected processes to the second guest.

This experiment uses GitHub's [runner scale set client](https://github.com/actions/scaleset) in public preview. It supports GitHub.com, shell steps and JavaScript actions. The image has Node.js 26 and Git. It has no Docker daemon for container actions, service containers or Docker builds.

## Set the trust boundary first

Use dedicated providers, a private Fabric home and a GitHub organization runner group restricted to trusted repositories and workflows. For this repository, allow only `ScriptedAlchemy/unkernel-runner-lab/.github/workflows/fabric-actions.yml@refs/heads/main`. Protect that branch and review changes to the workflow, scripts and test code. A runner label routes jobs. Anyone able to target the group can run code with the guest's network access. Keep fork PRs and untrusted code off this pool.

`--listen tailnet:47401` binds Fabric only to the host's current Tailscale IPv4 address, disables LAN announcements and fails at startup if Tailscale is unavailable. Allow TCP 47401 between the enrolled machines in your tailnet policy. Fabric still authenticates peers with pinned keys. The controller makes outbound connections to GitHub. No public webhook or Tailscale key in Actions is needed.

**Control guest egress separately.** Both providers must allow direct networking so the runner can reach GitHub. Guests can reach networks accessible to their hosts, including private services. Restrict access at the provider firewall to the [required GitHub endpoints](https://docs.github.com/en/actions/reference/runners/self-hosted-runners) and approved dependencies. Keep host credentials and sensitive services out of reach. Only trust providers that can see job data.

## Prepare a private fleet

Follow [provider setup](providers.md#enroll-a-second-machine) with the same source build on both ARM64 machines. Check `fabric doctor` for native VM support. Use a new `FABRIC_HOME` on each host and export it in every terminal, including the controller terminal.

```sh
export FABRIC_HOME="$HOME/.fabric-ci"
mkdir -m 700 "$FABRIC_HOME"
```

On the first machine, leave the seed running.

```sh
fabric up --fabric-name ci --name alpha --listen tailnet:47401 --allow-guest-network
```

In another terminal on alpha, run `fabric invite --out ci.invite`. Transfer the one-use invite privately to beta. Run the following on beta and omit `--invite-file ci.invite` on subsequent starts.

```sh
fabric join --name beta --invite-file ci.invite --listen tailnet:47401 --allow-guest-network
```

On alpha, check `fabric ls` for two ready providers. From the checkout root, use Go 1.27.3 or newer and Docker to install the optional controller and build the [runner image](../../native/actions/Dockerfile).

```sh
mkdir -p -m 700 "$FABRIC_HOME/bin"
(cd native/actions && go test -race ./... && go build -o "$FABRIC_HOME/bin/fabric-actions" .)
docker build --platform linux/arm64 -t fabric-actions:2.339.1 native/actions
fabric actions probe --image fabric-actions:2.339.1 --span --provider alpha --provider beta
```

The probe needs no GitHub credentials. Look for the runner version, different origin and peer boot IDs and a successful Span receipt with processes on both members. Boot IDs distinguish VMs. Check host identities separately to confirm two physical machines.

## Connect GitHub

Create and install a [GitHub App for the runner scale set](https://docs.github.com/en/actions/tutorials/use-actions-runner-controller/authenticate-to-the-api). Grant organization self-hosted runners read and write permission for an organization group. For a repository installation, grant repository administration read and write permission. Keep the PEM key in a private file outside the checkout. Set these variables only for the controller on alpha.

```sh
export FABRIC_ACTIONS_CLIENT_ID='YOUR_APP_CLIENT_ID'
export FABRIC_ACTIONS_INSTALLATION_ID='YOUR_INSTALLATION_ID'
export FABRIC_ACTIONS_KEY_FILE="$HOME/.config/fabric-ci/app.pem"
fabric actions start --org YOUR_ORG --group trusted-ci --label fabric-span-arm64 \
  --image fabric-actions:2.339.1 --span --provider alpha --provider beta
```

The controller creates a new scale set and polls for work. The label must be unique in the group. For a trusted private repository where **every** workflow author can use the fleet, replace `--org YOUR_ORG --group trusted-ci` with `--repo OWNER/REPO`. Repository mode has no runner group restriction. The controller does not verify repository visibility or group access policies.

Once the [experiment workflow](../../.github/workflows/fabric-actions.yml) is on the default branch, select **Actions → Fabric Span experiment → Run workflow** on `main`. The manual job uses `runs-on: fabric-span-arm64` with read-only repository access. Hosted checks still run on pull requests.

The listener and steps start on alpha with `FABRIC_SPAN=local`. The controller sends one just-in-time configuration over stdin. The runner keeps its configuration in private scratch under `/span-local`. Its work folder under `/tmp` is shared, including checkout files and step scripts. The [test script](../../scripts/actions-span.sh) runs parser tests on alpha and peer protocol tests on beta. For the remote process it clears the inherited environment, sets `FABRIC_SPAN=remote` and closes stdin. Paths under `/span-local` would keep the process on alpha. The script fails if the boot IDs match or either suite fails.

## Size and stop the pool

- Each guest defaults to 4 CPUs and 8192 MiB. Change these with `--cpus` and `--memory-mib`. `--max-runners` defaults to one job, which consumes one guest on each selected provider in Span mode.
- For a single guest, use a separate label, omit `--span` and select at most one provider. With no selection Fabric chooses a ready fleet provider. Use `--platform linux/amd64` and a matching image for a single x64 guest.
- Keep the job timeout below the provider's runtime limit. Stop the foreground controller with Ctrl-C after jobs finish. Shutdown cancels outstanding Fabric commands, closes the session and attempts to delete the scale set it created. After a crash or cleanup failure, check the logged set ID in GitHub before removing a stale registration.
- Automatic runner updates are disabled. Refresh the pinned runner version and both checksums, rebuild the image and repeat the probe before GitHub's runner update deadline.
