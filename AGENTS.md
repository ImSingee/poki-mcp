# Install Poki for your client

Connect Poki MCP to the MCP client the user already uses, such as Claude Code or Codex. Use the user's existing subscription and model. No extra model account is needed.

**Package path.** When the user wants the npm package instead of a source checkout, or the host has no build tools, install it with `npm install -g https://pkg.pr.new/ImSingee/poki-mcp@master` (or `pnpm add -g` with the same URL; no release is on the npm registry, so never install the bare name `poki-mcp`); it ships prebuilt helpers for linux-x64, linux-arm64 and darwin-arm64 and runs no install scripts. Run `poki doctor` instead of steps 1–2 and report every `MISSING` and `optional` item it prints. In step 4 register `poki mcp` (with `--state-dir DIR` for an isolated state directory) instead of `node "$PWD/src/stdio.mjs"`, and copy the skill from the installed package's `skills/poki-mcp`. Steps 5–6 apply unchanged, with `node <package directory>/bin/call.mjs`. See [Install the package](docs/install.md#install-the-package).

Follow these steps in order. At each **STOP**, tell the user what they must do and wait for confirmation. Report completed steps and the remaining steps. Never describe a stopped installation as complete.

1. **Check prerequisites.** Read [requirements](docs/install.md#requirements). Check macOS, full Xcode, Git, Node.js 24+, npm, Rust/Cargo, ffmpeg, and ffprobe. **STOP if Xcode is missing or unfinished.** Ask the user to install full Xcode, open it, and complete its setup. For another missing prerequisite, report the exact tool and installation hint before continuing.

2. **Clone and build.** Use the repository URL supplied by the user, or `https://github.com/ImSingee/poki-mcp.git`. Clone into a new directory, enter it, and run `./bin/setup`. If already in the intended checkout, use it. Continue only when setup exits successfully. Setup fetches its pinned dependency and builds the native helpers. See [installation troubleshooting](docs/install.md#fix-common-problems) on failure.

3. **Choose the state directory. Do not start the daemon by hand.** The stdio server registered in step 4 starts the shared daemon on its first tool call, logs it to `daemon.log` in the state directory, and lets it exit after 10 idle minutes. For an isolated installation, set `POKI_MCP_STATE_DIR` to a new absolute directory. Pass that same state directory to every client and terminal command below; the daemon a client starts inherits it. Keep existing services and their state directories unchanged. Only when the user asks for a long-lived or networked service, run `npm start` (`npm start -- --port 0` with an isolated state directory) with a persistent background process and a private log, wait for a log line containing `"event":"ready"`, and report its PID and log path (see [the long-lived service](docs/install.md#run-a-long-lived-service-optional)). Never print the token in `mcp.json`.

4. **Register your own client and install its skill.** Preserve existing configuration. From the checkout, choose only your client:

   - Claude Code: `claude mcp add --scope user poki-mcp -- node "$PWD/src/stdio.mjs"`. With an isolated state directory, add `--env POKI_MCP_STATE_DIR="$POKI_MCP_STATE_DIR"` before `poki-mcp`. Install the skill at `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/poki-mcp` (normally `~/.claude/skills/poki-mcp`).
   - Codex: `codex mcp add poki-mcp -- node "$PWD/src/stdio.mjs"`. With an isolated state directory, add `--env POKI_MCP_STATE_DIR="$POKI_MCP_STATE_DIR"` before `poki-mcp`. Install the skill at `${CODEX_HOME:-$HOME/.codex}/skills/poki-mcp` (normally `~/.codex/skills/poki-mcp`).

   Create the parent skill directory, then copy the whole `skills/poki-mcp` directory to that destination. If a skill or MCP entry already exists, inspect it and preserve unrelated changes. Read the installed `SKILL.md` before any phone operation. Verify the registered absolute path and the installed skill contents. Other clients use [the MCP configuration examples](docs/install.md#2-connect-an-mcp-client) and their supported skill directory. If tools or skills need a new session to load, tell the user.

5. **Pair the iPhone. STOP before any device command unless the user has confirmed this phone is prepared.** Ask the user to connect the iPhone over USB, unlock it, and accept **Trust This Computer**. **STOP for Developer Mode** until the user enables it and completes any restart prompts. **STOP for UI Automation** until the user enables it in Developer Settings. Read [physical iPhone setup](docs/physical-iphone.md) for developer support files and `node bin/prepare-device.mjs YOUR_DEVICE_ID`. Run that helper only after confirmation. If Apple support files are missing, ask the user to finish device preparation in Xcode. After pairing, keep the phone unlocked on the same network as the Mac. Device discovery alone does not prove screen capture or input works.

6. **Verify and report.** After the relevant user confirmations, run from the checkout with the daemon's state directory:

   ```sh
   node bin/call.mjs poki_mcp_status
   node bin/call.mjs list_devices
   ```

   The first call starts the daemon if none is running. Report the version, commit, `total_tools`, `approval_mode`, and whether the intended device appears. `approval_mode` is per MCP session: unless set explicitly, a client that supports MCP elicitation gets `ask-human` (Poki asks the person through that client and shows no dialog on its host), and any other client gets `host`. `bin/call.mjs` answers questions on its terminal when run in one, and reports `host` otherwise, so tell the user which mode their own client will get, and check `poki_mcp_status` from that client when you can. For `host`, tell the user that Poki asks nothing and their MCP client decides whether sensitive tools run; a client that runs tools without asking, such as LobeHub with its default `auto` permission (its `lh connect` does not handle elicitation yet), runs them unconfirmed (see [approval](docs/tools.md#approval--clipboard-behavior)). The default MCP `tools/list` exposes the tools for phone tasks. `total_tools` counts the complete catalog, including tools callable without default discovery. `POKI_MCP_TOOLS=all` exposes the complete list. Verify current output instead of treating either count as proof that installation works. Report any untested pairing or phone operation explicitly.

## Update

When the user asks to update Poki, run `./bin/poki update` from this installation. A source checkout must be on its default branch (`master` for this repository) with no local changes, including untracked files. The command runs `git fetch`, then `git merge --ff-only --no-overwrite-ignore @{upstream}`, then `./bin/setup`. If incoming files conflict with local ignored files, the merge stops and preserves them. If it stops, report the reason and preserve the user's changes. Do not reset, stash, or switch branches on their behalf. For an installed package, the command prints how to reinstall it from its pkg.pr.new URL; no release is on the npm registry.

A successful source update does not restart a running daemon. Run `node bin/call.mjs poki_mcp_status` with the same `POKI_MCP_STATE_DIR`: it replaces an idle daemon that a client started automatically. If it reports that this daemon is still busy, wait for the named work to end, or stop the named pid after the user confirms. If the user runs a `npm start` service or a user service, the call reports that it runs older code: tell the user to stop it and start it again, using the same `POKI_MCP_STATE_DIR`. After that, call `poki_mcp_status` again. Report the installed version and any remaining update notice.

Poki checks for a newer Poki MCP release at service startup and once per day. It lists the repository's `vX.Y.Z` tags (`https://api.github.com/repos/ImSingee/poki-mcp/git/matching-refs/tags/v`) and reads that release only when it is newer. These anonymous requests send no token, device information, or conversation data. Results and failed attempts are cached for 24 hours in `POKI_MCP_STATE_DIR/update-check.json`. With the default state directory, this file is in `~/Library/Application Support/PokiMCP`. Startup does not wait for the request. Requests time out after 1.5 seconds, and failures stay silent. Status includes a newer stable version, the first sentence of its release notes, a release link, and `poki update`. Tell the user when that notice appears.

To disable checks and notices, set `POKI_NO_UPDATE_CHECK=1` before starting the service.

## Develop in this repository

This repository is the Linux port of Poki MCP. Linux is the primary target; macOS keeps working where its host tools exist. The standalone Poki Agent and its messaging channels, the Poki iPhone app, Poki Setup and their release pipeline are not part of this fork.

| Area | Path |
| --- | --- |
| MCP daemon and stdio bridge | `src/` (`src/daemon.mjs`, `src/stdio.mjs`), tool catalog in `src/data/tools.json`, reference in [docs/tools.md](docs/tools.md) |
| Rust device bridge and Linux OCR | `native/bridge/` (`poki-native`, `ocr`), see [native/NATIVE.md](native/NATIVE.md) |
| macOS-only host helpers | `native/ocr.swift`, `native/simulator.m` |
| Linux guide and router deployment | [LINUX.md](LINUX.md), `deploy/istoreos/` |

```sh
npm test                                          # All root Node.js tests
node --test test/coordination.test.mjs            # Run one test file
npm run build:native                              # Rebuild build/poki-native and build/ocr (plus build/simulator on macOS)
cargo test --manifest-path native/bridge/Cargo.toml
```

`npm run build:native` and `cargo test` need `.deps/idevice`, which `./bin/setup` fetches through `bin/build-idevice`. `.github/workflows/tests.yml` runs the full setup and every test file on Ubuntu; keep it passing. `.github/workflows/preview.yml` builds the native helpers for linux-x64, linux-arm64 and darwin-arm64 into `prebuilt/<platform>-<arch>/` and publishes the package to pkg.pr.new on every pull request and push to `master` ([preview packages](docs/install.md#preview-packages)); keep it passing too.

- **Write regression tests that fail on the old code.** Every bug fix needs a test that reproduces the defect before the fix and passes after it.
- **Keep both hosts in mind.** A change to a host command needs a Linux path (`pymobiledevice3`, `plistutil`, `zip`/`unzip`) next to the macOS one (`devicectl`, `plutil`, `ditto`).
- **State your real test surface.** Say whether you tested in unit tests, on a Simulator, or on a physical iPhone over USB or RemotePairing, and name anything left untested.
