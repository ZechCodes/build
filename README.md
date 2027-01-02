# Build

> [!WARNING]
> **Build is currently in an invite-only alpha.** Build currently prioritizes validating
> features over code quality. Much of the codebase is AI generated and has received
> minimal review.
> Reviews and improvements are welcome; please read
> [Before you write code](CONTRIBUTING.md#before-you-write-code) before contributing.
>
> Join the waitlist at [getbuild.ing](https://getbuild.ing).
> What works today: the bridge on macOS
> and Linux (Intel and ARM), the web client and the desktop app, several paired
> machines at once, Claude Code and Codex CLI, Pi and OpenCode on Linux and macOS, and git worktree or
> Rift copy-on-write isolation. What does not yet: a native Windows bridge
> and self-updates for a bridge you built yourself. For WebRTC,
> the app shows a device as blocked when both the direct and TURN paths fail.

**Your agents. Your machine. Your call.**

You set a goal from any device. An agent on *your* hardware builds it on its
own branch; you review the diff, comment and send it back, and when it is right
you merge.

![The Build task board: tasks in Backlog, Ready, In progress, In review and Done, with the agents working on them](docs/images/task-board.png)

## Install

```sh
# Bridge: installs the daemon, pairs it, and enables its background service
curl -fsSL https://getbuild.ing/install.sh | sh

# Desktop app: installs the app for the current user
curl -fsSL https://getbuild.ing/install-desktop.sh | sh
```

The bridge installer supports macOS and Linux on Intel/x86_64 and ARM64.
Build Desktop supports Apple Silicon Macs and Linux on x86_64 and ARM64;
Intel Macs can use the browser client. No website login or download token is
required. The bridge goes in
`~/.local/bin`. The desktop app goes in `~/Applications/Build.app` on macOS, or
`~/.local/share/build-desktop` on Linux, with a launcher in `~/.local/bin` and
an application-menu entry. Run the desktop installer again to update.
Application sign-in and bridge pairing still use your Build account.

Both installers verify SHA-256 checksums and verify the release's Sigstore
signature when `cosign` is installed. Downloads come from the public
[`build-releases`](https://github.com/ZechCodes/build-releases/releases)
repository. The bridge follows its latest release; the desktop installer
resolves the `desktop-latest` version pointer and then downloads that specific
desktop release. This keeps the two products' versions independent.

To select a version, set `BUILD_BRIDGE_VERSION` or `BUILD_DESKTOP_VERSION` on
the shell receiving the script, for example:

```sh
curl -fsSL https://getbuild.ing/install-desktop.sh | BUILD_DESKTOP_VERSION=0.1.1 sh
```

### Pairing

The bridge installer runs `build-bridge pair`, which prints a pairing code, the
first 32 hex digits of the device's key fingerprint, and an `approve at:` link.
The link opens Build's **Add a device** screen with this device already looked
up, after sign-in if you are signed out. Check that the fingerprint matches,
then press **Approve & pair**. Approve only a device you just ran the installer
or `build-bridge pair` on: approving gives that machine access to your account,
and anyone can send you a pairing link. You can also type the code into **Settings → Devices → Add
a device**.

If this machine's stored pairing was revoked, or the api no longer knows it,
`pair` sets the old identity aside in `~/.build` as
`identity.json.retired-<device id>` and pairs it as a new device. It takes
that answer only from the api that approved the device; when another api
(a different `BRIDGE_API_URL`) gives it, `pair` stops, changes nothing and
exits with status 3, and `build-bridge pair --retire` takes that api's word.
A device paired before 0.2.7 counts as approved by `https://getbuild.ing`, so
one paired with another api then needs `--retire` after a revoke. When a
retire was a mistake, stop the run and move the file back:

```sh
mv ~/.build/identity.json.retired-<device id> ~/.build/identity.json
```

To build either one from source, see
[Build locally](CONTRIBUTING.md#build-locally).

## Supported agents

Choose **Claude Code** or **Codex CLI** for each agent. On **Linux and macOS** you can
also choose **Pi** (stable 1.x from 1.4.0, RPC mode) or **OpenCode** (stable
2.x from 2.6.7, server mode). Install the CLI on the machine running the
bridge and sign in there if your provider requires it.

The bridge looks for Pi and OpenCode each time it starts. After an
install or upgrade, restart the bridge to refresh the selection. If an
installation needs attention, the model picker explains what to check.
See [Pi and OpenCode setup](docs/using.md#pi-and-opencode-on-linux-and-macos) for install
locations, Node requirements and individual opt-outs.

## How it works

Manage coding agents on your machines with git-native review. The bridge runs
the agents on your machine.
You can talk to them in their threads, review diffs with batched comments,
merge from the same screen, and open their terminals when you need them.

The app connects to your bridge over WebRTC or verified HTTPS.

- WebRTC encrypts traffic end to end between your app and bridge, including through TURN.
- For personal HTTPS, who can read traffic depends on where your TLS or private tunnel ends.
- Hosted HTTPS passes through Cloudflare. Cloudflare tunnels encrypt traffic in transit, but TLS terminates at Cloudflare's edge, not at your Build bridge. During the invite-only alpha, each account can use up to three Build tunnels. This limit applies to the alpha only and may change. Pairing a new device does not create a tunnel.

The diagram shows WebRTC signaling and data paths.

```
                    getbuild.ing                relay.getbuild.ing
┌─────────┐  HTTPS ┌────────────┐  /internal/*  ┌────────────┐  wss ┌─────────┐
│ browser │◄──────►│ skriftapp  │◄──────────────│ Rust relay │◄────►│ bridge  │
│  (SPA)  │        │ api + SPA  │               │ rendezvous │      │ (user's │
└──┬─┬────┘        └─────┬──────┘               │    only    │      │  box)   │
   │ │                   ▼                      └────────────┘      └────┬────┘
   │ │             Postgres 16                        ▲                  │
   │ └────── wss /ws/client (while negotiating) ──────┘                  │
   └╌╌╌╌╌╌ WebRTC DataChannels (direct; Cloudflare TURN fallback) ╌╌╌╌╌╌╌┘
```

Build's app server authenticates you and manages device registration. For
WebRTC, the relay carries the negotiation until both DataChannels open. The
app then closes the relay socket and sends application data over those channels,
directly or through TURN. Verified HTTPS sends application calls and events to
the configured bridge endpoint using REST and SSE.

| Component | Where | What |
|---|---|---|
| `bridge/` | user machines | Rust device daemon: worktree-per-task, full-PTY harnesses, Build's MCP tools for agents, git-diff watcher, durable task store, WebRTC and verified HTTPS, device pairing |
| `bridge/src/bin/relay.rs` | relay.getbuild.ing | Rust WebRTC signaling broker for `/ws/device` (Ed25519 auth) and `/ws/client` (gateway-token auth). Carries sealed session setup and `rtc.*` signaling. The API owns presence and transport keys |
| `skriftapp/` | getbuild.ing | Python app server (Skrift): passkey auth, device registry/approval, gateway tokens, web push, the admin transport page (how sessions reach bridges: direct / TURN / relay), serves the SPA |
| `spa/` | built into skriftapp | Vite vanilla-ES-module web client: task board, agent threads, diff review, terminal drawer; all deps self-hosted, zero CDN |
| `desktop/` | user desktops | Sandboxed Electron client for the hosted SPA; connects to a separately installed bridge the same way the browser does |
| `web/` | dev only | Node WebRTC QA harness |
| `deploy/` | | podman compose stack + k8s manifests and the cutover runbook |

Build maintains the WebRTC crypto layer in [`transport/`](transport/README.md):
the JS binding serves SPA and web; Python is the compatibility reference, not
an app runtime dependency. The Rust implementation remains in
`bridge/src/transport.rs`. Consumers, CI and app/QA images use this checkout,
with committed locks and no first-party sibling clone. The
[original repository and pin](transport/UPSTREAM.md) remain provenance; Build
is the maintenance and audit source of truth. The imported JS/Python work
retains its [own license notice](transport/LICENSE.md).

On WebRTC, Cloudflare TURN can observe source IPs, traffic sizes and timing
while relaying DTLS ciphertext. DTLS encrypts the DataChannels between the
app and bridge. The peers exchange their DTLS fingerprints in sealed signaling
through the relay. Direct WebRTC exposes each peer's IP to
the other. The API mints short-lived TURN credentials per authenticated user
(`TTL_SECONDS` in `skriftapp/buildapp/ice_servers.py`) and the browser sends
them to the bridge inside the sealed session.

How each piece is built inside (the bridge's RPC and push model, its state,
stores, harnesses and MCP tools; the web client's cache, connection state
machine and surfaces) is in [`ARCHITECTURE.md`](ARCHITECTURE.md).

## More

- [Using Build](docs/using.md): devices, device project folders, projects and
  workspaces, work isolation (git worktrees or Rift).
- [Voice agent](docs/how-to/voice-agent.md): experimental and off by default. Setup,
  recovery and turning it off.
- [Contributing](CONTRIBUTING.md): getting started, building locally, testing,
  and the working rules.
- [Releasing the desktop app](docs/releasing.md), and the bridge's release
  procedure in [`deploy/README.md`](deploy/README.md), which also covers
  running the whole stack. Production deploy:
  [`deploy/k8s/CUTOVER.md`](deploy/k8s/CUTOVER.md).
- [Changelog](CHANGELOG.md).
- [`planning/v2/`](planning/v2/): the full scope, UI design brief and roadmap.
- Brand assets: official SVG and PNG artwork (the transparent mark and
  black-on-mint, mint-on-black and black-on-white variants), and how to
  regenerate the website, SPA and desktop icons from it, are in
  [`assets/brand/`](assets/brand/README.md).

## License

Copyright (C) 2026 Zech Zimmerman

Build is licensed under the [GNU Affero General Public License v3.0
only](LICENSE) (`AGPL-3.0-only`). You are free to use, modify and self-host it.
If you run a modified version as a network service, you must offer its source
to the service's users under the same license. Commercial licensing is
available from the maintainer.

The imported JS/Python secure transport under `transport/` is an explicit
exception to the root AGPL scope. It retains its own
[Business Source License 1.1 notice](transport/LICENSE.md), including the
four-year change period and MIT change license; importing it does not relicense
it or establish that a change date has elapsed. Package-local copies of that
notice carry the same terms. [Provenance](transport/UPSTREAM.md) records the
pinned source and amendments. The existing Rust transport remains in the
AGPL-licensed bridge.

Outside that transport scope, contributions are accepted under the AGPL and a signed
[Contributor License Agreement](CLA.md), as described in
[CONTRIBUTING.md](CONTRIBUTING.md).
