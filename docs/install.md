# Install

There are two ways to install Poki MCP: the npm package, which carries prebuilt native helpers and needs no build tools, or a source checkout built with `./bin/setup`. The package is described first; the rest of this guide installs from source on a Mac, which needs full Xcode.

For remote access, see [Remote iPhone over LAN or Tailscale](remote-iphone.md). Both paths require initial trusted USB setup; cross-network access also requires Tailscale.

> Using a Linux host instead of a Mac? This fork supports physical iPhones from Linux — follow [LINUX.md](../LINUX.md) rather than the requirements and steps below.

## Install the package

The `poki-mcp` package ships the native helpers prebuilt for `linux-x64`, `linux-arm64` and `darwin-arm64` in `prebuilt/<platform>-<arch>/`. It runs no install, postinstall or prepare scripts, so it installs the same with `npm install --ignore-scripts` and with pnpm's default of not running dependency build scripts. There is no separate setup step.

No release is published on the npm registry yet, so install it from its pkg.pr.new URL, never by the bare name `poki-mcp`: that name on the registry is not this project's. `https://pkg.pr.new/ImSingee/poki-mcp@master` is the newest build of `master`; a pull request's or a commit's build is in [Preview packages](#preview-packages).

```sh
npm install -g https://pkg.pr.new/ImSingee/poki-mcp@master   # or: pnpm add -g https://pkg.pr.new/ImSingee/poki-mcp@master
poki doctor               # or: poki doctor --json
```

Without installing it, `npx -y https://pkg.pr.new/ImSingee/poki-mcp@master doctor` runs the same check.

`poki doctor` checks this host and starts nothing. For each component it prints `ok`, `MISSING` (required) or `optional` (missing, needed only by the features it names), with an installation hint:

- Required: Node.js 24 or newer; this platform's helpers (`poki-native --version` must run; `ocr`, `idevice-tools` and on macOS `simulator` must be executable); the sharp image library; a writable state directory; `ffmpeg` and `ffprobe` (recording, and the H.264/JPEG fallback of the screen panel); on Linux `plistutil`, `zip` and `unzip` (app installation and app containers).
- Optional: usbmuxd (iPhones by USB only; RemotePairing works without it); on Linux tesseract with the `chi_sim`, `eng` and `jpn` data (OCR) pymobiledevice3 (developer disk image installation, `terminate_app`, crash logs and app containers over USB) and avahi with nss-mdns (`.local` RemotePairing hosts); on macOS Xcode's `xcrun devicectl` and `simctl` (the Simulator, `build_and_run` and the devicectl paths).
- Last, whether a service runs for the state directory and, if one does, its `poki_mcp_status` summary and the number of devices `list_devices` returns.

It exits 1 when a required component is missing, otherwise 0. A tool that needs a missing program says so and points to `poki doctor`.

Register the stdio server with your client. `poki mcp` takes `--state-dir DIR`, `--approval-mode ask|host|allow` and `--tools default|all`, which set `POKI_MCP_STATE_DIR`, `POKI_MCP_APPROVAL_MODE` and `POKI_MCP_TOOLS`; a flag wins over its variable. `poki-mcp`, the command `npx` runs, is `poki mcp` unless its first argument is itself a command (`mcp`, `doctor`, `update`, `passcode` or `help`).

```sh
claude mcp add --scope user poki-mcp -- poki mcp
codex mcp add poki-mcp -- poki mcp
```

Without a global install, a client can start it with `npx -y https://pkg.pr.new/ImSingee/poki-mcp@master mcp`. A LobeHub custom MCP connector of type STDIO, or any client that uses `mcpServers` JSON:

```json
{
  "mcpServers": {
    "poki-mcp": {
      "command": "npx",
      "args": ["-y", "https://pkg.pr.new/ImSingee/poki-mcp@master", "mcp"]
    }
  }
}
```

Add `"--approval-mode", "host"` (or `ask`, `allow`) to the arguments to choose the approval mode. Without it, Poki asks the person through the client (MCP elicitation) when the client supports that, and otherwise runs in `host` mode: it asks nothing and the client decides. LobeHub runs tools without asking by default (`auto`) and its `lh connect` does not handle elicitation yet, so set the sensitive tools to require approval there (see [approval](tools.md#approval--clipboard-behavior)). The skill is in the package: copy `skills/poki-mcp` from the installed package (`$(npm root -g)/poki-mcp/skills/poki-mcp`, or `$(pnpm root -g)/poki-mcp/skills/poki-mcp`) to your client's skill directory.

`poki update` in a package installation prints how to reinstall it from `https://pkg.pr.new/ImSingee/poki-mcp@master`. `npx` can keep using a copy it cached; remove `~/.npm/_npx` to fetch the newest build.

On another platform, or to change the code, build from source as below. Prepare a physical iPhone as in [Physical iPhone setup](physical-iphone.md); the package includes `bin/prepare-device.mjs` and `bin/prepare-remote.mjs` (run them with `node` from the installed package directory).

## Requirements

- **macOS 15 or later** with a full **Xcode** installation from the App Store, opened at least once to finish its first-launch setup (Command Line Tools alone are not enough). Xcode also provides Git.
- **Git**
- **Node.js 24+** and **npm** (required for both the daemon and the stdio client)
- **Rust / Cargo** with Rust 2024 edition support, from [rustup.rs](https://rustup.rs). Setup always uses it to build the iPhone bridge, even if you use only the Simulator.
- **`ffmpeg` and `ffprobe`**, from `brew install ffmpeg` (required for recording; checked during `./bin/setup`)
- **iOS Simulator runtime** installed in Xcode (for simulator targets)
- **Apple developer support files** already installed on the Mac (for physical-device developer services)

`./bin/setup` checks for these requirements and stops with an installation hint if any are missing. You do not need to set any environment variables. All settings in [Configuration and sessions](configuration.md) are optional.

> **Reference environment**: Prepared on an Apple silicon Mac with macOS 27.3, Xcode 27.0 (`27A5209h`), Node 26.10.0, npm 11.19.1, Rust/Cargo 1.99.0, Python 3.13.0, and `ffmpeg`/`ffprobe` 9.0.2. These versions record the build environment rather than claiming that every tool and parameter works across all platform versions.

If you received the optional `poki-v0.1.1-macos-arm64.tar.gz` build, follow its bundled README; the source installation below does not depend on that archive.

## 1. Build from Source

```sh
git clone https://github.com/ImSingee/poki-mcp.git
cd poki-mcp
./bin/setup
```

`./bin/setup` takes a few minutes on a first build. What it does:

- Fetches `jkcoxson/idevice` at commit `89702099f4d7552f704f93b4526756abda319ceb` into `.deps/idevice` verifies its revision and working tree (stopping without modifying `.deps/idevice` if it has another revision or other changes), and applies `native/patches/idevice-host-identity.patch`. An older Poki version refuses the patched checkout: before building one, run `git -C .deps/idevice checkout -- .`.
- Installs locked npm dependencies.
- Builds the Rust physical-device bridge, Swift OCR helper, and Objective-C simulator bridge. (If you modify native code later, rebuild with `npm run build:native`.)

Setup does **not** install Xcode, developer disk images, device profiles, or signing identities.

You do not need to start the daemon yourself. The stdio server that every client registers (`src/stdio.mjs`, next step) answers `tools/list` itself. On its first `tools/call`, it finds the one daemon for its state directory or starts one:

- It takes `daemon.lock` in the state directory, starts `node src/daemon.mjs --auto` in the background, and waits until the daemon answers. The process holding the lock touches it while it waits, so a lock untouched for 20 seconds, or left by a process that is gone, is broken. A call that still cannot start the service names the lock file and its holder.
- Only a tool call starts the daemon. Listing tools, the client's background stream, closing a session and heartbeats never do, so a daemon you stopped stays stopped while clients remain connected, until one of them calls a tool. Set `POKI_MCP_AUTOSTART=0` for a client that must only use a daemon that already runs (for example a container whose daemon runs in another container). The daemon's output goes to `daemon.log` (`0600`) in the state directory.
- The daemon listens on a free port on `127.0.0.1`, so it is not exposed to external networks, and it is not registered as a login item. Its endpoint and bearer token are written to `mcp.json` (`0600`) in the state directory (`~/Library/Application Support/PokiMCP` by default) and removed on normal shutdown. The token is internal; you never configure it.
- Several stdio processes share that daemon: several clients, or one client that starts and stops stdio processes as it needs them, such as LobeHub's `lh connect`. Device locks and the queues of other sessions live in the daemon. A session belongs to one stdio process: when that process exits, or stops sending its heartbeat (every `POKI_MCP_HEARTBEAT_MS`, default 10 seconds) for three intervals because it was killed, the daemon closes its session, which ends its leases, element refs, recordings and simulated locations. A pool that reaps stdio processes, as `lh connect` does, therefore loses that state with the process; acquire a lease again in the next one. State that has to outlast a stdio process belongs to the daemon itself, not to a session. The daemon judges this by the heartbeat and by its answer to `/version`, never by process ids, and every daemon has its own instance id, so one restarted on a fixed port with a fixed token is still found as a new one; so a client and a daemon in different PID namespaces (separate containers sharing the state directory) work together.
- The daemon exits after it has been idle for `POKI_DAEMON_IDLE_EXIT_MS` (default 10 minutes): no session, no lease, no call in progress, and no background recording or simulated location.
- If the daemon is gone, the next call starts a new one. A call that never reached the daemon (a refused connection, or a token the daemon rejects) is sent once more. A connection lost during a call is reported and not sent again, because the device may already have acted.
- After a package upgrade, relaunch the client’s Poki stdio process from the updated global command. On its first tool call it compares the running daemon’s startup commit with its own, even when both packages have the same version in separate pnpm directories. It replaces an idle automatic daemon from an older preview. A client pinned to an earlier numbered preview can reuse the newer daemon. For in-place source updates, an already connected stdio process can also replace a daemon whose files changed. If the old daemon is still busy (leases, calls in progress, background work), the call fails with an error that names that work; retry when it ends, or stop the pid it names. A daemon from before 0.2.0 counts as a `npm start` service (see below).
- The daemon takes its settings from the client that started it, but only those: the `POKI_` settings it reads, `PATH`, `HOME`, locale, Xcode, certificate and proxy variables (see [configuration](configuration.md#environment-of-a-daemon-a-client-starts)). It never takes that client's secrets, such as model API keys or `POKI_MCP_TOKEN`. Set daemon settings, such as `POKI_MCP_STATE_DIR`, in the MCP `env` of every client of the state directory: whichever client starts the daemon decides them for all. `POKI_MCP_APPROVAL_MODE` there applies to that client's own session only.

### Run a long-lived service (optional)

`npm start` runs the daemon in the foreground until you stop it. Use it, or a user service as described in [LINUX.md](../LINUX.md#running-the-daemon-as-a-user-service), when the daemon should keep running, serve clients on other machines (`POKI_BIND_HOST` and `POKI_HOST_ALLOW`; see [Configuration](configuration.md)), or run with settings of its own. It listens on `127.0.0.1:47825` by default, never exits on idle, and is never restarted by a stdio process. Clients that find it in `mcp.json` use it instead of starting their own. Start it before its clients; if an automatic daemon already runs for that state directory, stop it first (its pid is in `mcp.json`). After an update, stop it and start it again yourself.

## 2. Connect an MCP Client

Replace `/absolute/path/to/poki` with the absolute path to your checkout, and ensure `node` (24+) is on the MCP client's `PATH`.

From the checkout, `"$PWD/src/stdio.mjs"` gives the same absolute path in a shell command.

**Claude Code:**

```sh
claude mcp add --scope user poki-mcp -- node /absolute/path/to/poki/src/stdio.mjs
```

**Codex:**

```sh
codex mcp add poki-mcp -- node /absolute/path/to/poki/src/stdio.mjs
```

**Codex (`config.toml`):**

```toml
[mcp_servers.poki-mcp]
command = "node"
args = ["/absolute/path/to/poki/src/stdio.mjs"]
startup_timeout_sec = 30
tool_timeout_sec = 900
```

**Clients using `mcpServers` JSON:**

```json
{
  "mcpServers": {
    "poki-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/poki/src/stdio.mjs"]
    }
  }
}
```

### Let your agent install it

Paste this prompt into your agent:

```text
Install https://github.com/ImSingee/poki-mcp following its root AGENTS.md, including the MCP skill, and stop whenever you need me to act.
```

[AGENTS.md](../AGENTS.md) covers prerequisites, source setup, registration in your own client, skill installation, iPhone pairing, and verification. It names each user-only stop, including Xcode setup, Trust This Computer, Developer Mode, and UI Automation.

The default MCP `tools/list` exposes the tools for phone tasks. `poki_mcp_status.total_tools` reports the size of the complete catalog. Set `POKI_MCP_TOOLS=all` in the client's environment and reconnect to discover the complete catalog. Read and report the actual values. Neither count proves that the phone is ready.

## 3. Verify from the Terminal

Each stdio MCP client gets its own session, which keeps its leases and recordings until the client exits. `bin/call.mjs` works differently: each run starts its own stdio process, which starts the daemon if none is running, opens a session named `terminal`, makes a single call, and closes the session on exit. Even though runs use the same session name, they do not share state, so leases and recordings do not carry over to the next run. Every device tool needs `device`, an id from `list_devices` or an exact device name:

```sh
node bin/call.mjs poki_mcp_status
node bin/call.mjs list_devices
node bin/call.mjs start_simulator '{"model":"iPhone 18 Pro"}'
node bin/call.mjs take_screenshot '{"device":"YOUR_DEVICE_NAME_OR_ID"}'
node bin/call.mjs list_elements '{"device":"YOUR_DEVICE_NAME_OR_ID","source":"accessibility"}'
```

`list_devices` with `{"include_all_simulators":true}` lists the models that `start_simulator` can create. `start_simulator` names a new simulator `Poki MCP <model>` and returns its id; pass that id as `device` in later calls.

To use a physical iPhone, first pair it with your Mac over USB. After that, keep both devices on the same local network with the phone unlocked. See [Physical iPhone setup](physical-iphone.md).

## Preview packages

Every pull request and every commit on `master` is published as a preview package on [pkg.pr.new](https://pkg.pr.new) by `.github/workflows/preview.yml`. A preview package carries prebuilt native helpers (`poki-native`, `ocr`, `idevice-tools`, `idevice_id`, and on macOS `simulator`), so it needs no Rust toolchain and no `./bin/setup` build. The runtime requirements of your host still apply; `poki doctor` checks them (see [Install the package](#install-the-package)).

Replace `<ref>` with a pull request number, a short commit SHA, or `master`. Run it directly:

```sh
npx -y https://pkg.pr.new/ImSingee/poki-mcp@<ref> mcp
```

Or add it to a project and run its command:

```sh
pnpm add https://pkg.pr.new/ImSingee/poki-mcp@<ref>
pnpm exec poki mcp
```

Preview packages cover Linux on x64 and arm64 with glibc 2.35 or newer (built on Ubuntu 22.04) and macOS on Apple silicon. They do not cover Intel Macs or musl-based Linux such as Alpine; build those hosts from source. A preview is built from unreviewed code, so install a pull request's preview only when you trust that change.

## Fix common problems

| What you see | What to do |
| --- | --- |
| `... is not installed or not executable on this host` from a tool, or a missing helper in `prebuilt/` | Run `poki doctor`. It names each missing component, the features it affects and how to install it. |
| `Missing prerequisite: <tool>` from `./bin/setup` | Install what the message names, then run `./bin/setup` again. Setup keeps the existing `.deps/idevice` checkout, and Cargo continues its build. |
| `Poki MCP needs the full Xcode` from `./bin/setup` | Only the Command Line Tools are active. Install Xcode and run the commands in the message. |
| `STATUS=94`, `This device isn't eligible for the requested build`, or `ddi_refused` while installing a developer disk image | Check the Xcode and iOS versions in the error. The image may be too old for the phone, for example Xcode 26.6 with iOS 27.2. Update Xcode to support this iOS version (iOS 27 requires Xcode 27). Open Xcode once and wait for its components to finish installing. Rerun the same `prepare-device` or `install-iphone` command. Poki does not need to be reinstalled. If you passed `--image`, replace it with the updated Xcode image first. An unavailable or unknown version means detection failed, not that compatibility was confirmed. |
| `Poki MCP could not start` or `Poki MCP did not become ready` | The automatic daemon failed to start. The message ends with the last lines of `daemon.log` in the state directory. Fix what they name and retry the call. If you set `POKI_MCP_STATE_DIR`, set the same value for every client. |
| `... runs older code ... and is still busy` | An automatic daemon from before an update still has leases, calls or background work. Retry when that work ends, or stop it with the `kill` command in the message. |
| `... was started with npm start and runs older code` | Stop that service and start it again with `npm start`, or stop it and let the client start its own daemon. |
| `The service is running old code. Stop the running service and restart it with npm start.` | A `npm start` service whose files changed after it started (an update). Stop it and start it again. An automatic daemon in the same state is replaced by the stdio process on the next call, so this message does not reach its clients. |
| `... was started with npm start and runs older code (before 0.2.0 ...)` | A service from before 0.2.0 is still running. Stop it; the next call starts a current one, or run `npm start` again. |
| `This MCP session was closed. Start a new one.` | The client's session ended (its stdio process closed it, or `bin/call.mjs` finished) while a call was still on its way. Send the call again from a connected client. |
| `usbmuxd answered, but no iPhone is attached over USB` | macOS has not attached the iPhone. Check the Finder sidebar. If Finder does not show it either, connect it directly with a data cable, unlock it, and accept **Trust This Computer**. To use the iPhone without a cable, pair it over Wi-Fi with `pair_device`; usbmuxd's network (Wi-Fi sync) connections are not used. |
| An input validation error on `device`, such as `expected string, received undefined` | Every device tool takes `device` since 0.2.0. Call `list_devices` once and pass its id on every call. |
| `Several devices match "<name>"` | Pass the device's id from `list_devices` as `device`. |
| `No connected device is named "<name>"` | Call `list_devices` and pass one of its ids as `device`. |
| `npm start` reports that the default port is in use | Run `npm start -- --port <port>`. Clients read the port from `mcp.json`. |
| A second daemon on one Mac | Give each daemon, and the clients that use it, its own `POKI_MCP_STATE_DIR`. Each writes `mcp.json` in its folder, and a normal shutdown removes it. |
| Sensitive tools run without any confirmation | The session runs in `host` approval mode (its client does not support MCP elicitation, or the mode was set to `host`), and the client runs tools without asking. Set those tools to require approval in the client, or see [Approval & Clipboard Behavior](tools.md#approval--clipboard-behavior). |
| `tap_text` cannot find English text | A new simulator uses the language of the Mac. Target the text as it appears on screen. |
| Screenshots work, but touch fails with `no display service` | The developer disk image on the iPhone lacks the display service. See [Touch and text input fail](physical-iphone.md#touch-and-text-input-fail). |
| `This device is not recording` from `bin/call.mjs` | A recording ends when its session closes. Record from one MCP client session. |
