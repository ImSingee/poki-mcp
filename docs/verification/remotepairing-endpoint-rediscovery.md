# RemotePairing endpoint rediscovery verification

Implementation tested: the `remotepairing-rediscovery` worktree, based on
`d8a56193`. Checks below were run on 2026-12-10 against a physical iPhone whose
IP address stayed the same while its advertised `_remotepairing._tcp` port moved
from `49152` to `60293`.

## Behavior under test

- A saved pairing record and UDID remain the device identity; configured
  `host` and `port` are only a mutable connection cache.
- Poki browses `_remotepairing._tcp` directly with multicast DNS, without
  requiring Avahi or another system discovery daemon.
- Advertisements order candidates only. An endpoint is cached only after the
  saved pairing record passes pair-verify, the encrypted tunnel and RSD
  handshake complete, and the handshake reports the configured UDID.
- A verified endpoint change replaces only that device's helper; the MCP
  service, pairing record, and other helpers remain running.

## Automated validation

| Check | Result |
| --- | --- |
| Full Node suite (`npm test`) | 597 passed, 7 skipped, 0 failed |
| Final focused RemotePairing suite (`node --test test/remote.test.mjs`) | 10 passed |
| Full Rust suite (`cargo test --locked --manifest-path native/bridge/Cargo.toml`) | 116 passed, 0 failed |
| Release native helper build (`npm run build:native`) | Passed |

Coverage includes changed-port and changed-address recovery, helper rebuilds,
no repeated rediscovery after the first rebuild, no discovered Bonjour service,
candidates rejecting the pairing record, service-not-ready diagnostics,
cryptographic candidate preference and endpoint deduplication, no-altIRK
behavior, and preservation of unrelated cache fields.

The fixture daemon does not implement real mDNS or cryptographic pair-verify.
Those properties come from native unit tests and the physical checks below.
The old temporary mDNS probe used during tuning was diagnostic-only and is not
part of the implementation.

## Physical validation

The validation copied the real pairing record into an isolated state directory
and deliberately left the copied cache on the old port. No pairing file,
device identifier or raw LAN address is included here.

| Scenario | Result |
| --- | --- |
| Direct final rediscovery command | Succeeded in 0.518 s on the final build with `identity=bonjour_auth_tag_and_pair_verify` and port `60293`. |
| End-to-end MCP recovery | The stale cache was rewritten to port `60293`; `get_foreground_app` returned the real foreground application in successful runs. No manual configuration edit, full MCP restart or re-pairing occurred. |
| Repeated foreground use after recovery | A follow-up foreground call succeeded in about 4 s against the already rebuilt helper. |
| Multiple LAN advertisers | With a second `_remotepairing` advertiser present, successful reports showed several candidates but only the cryptographically matching endpoint was pair-verified and cached. |
| Final cleanup | `disconnect_device` closed the isolated helper cleanly. |

The end-to-end success was first observed before the final mDNS browse-window
reliability tuning. The tuning only changed how long direct browsing waits and
when it stops after resolving a cryptographically matching advertisement. After
that change, six direct rediscovery runs against the real phone all succeeded
(about 1.3–4.8 s), with one verified attempt and the expected pairing identity.

One final end-to-end smoke rewrote the cache correctly but the phone's
accessibility service did not return a tree within 20 seconds, so that single
run is not counted as a foreground-read success. It did demonstrate that the
final binary's discovery, pair verification, cache rewrite, helper replacement
and graceful cleanup completed; direct rediscovery on the same final binary
succeeded. The earlier foreground successes remain the end-to-end application
evidence.

## Limits

These are individual physical runs, not a long-duration multicast reliability
study. mDNS still depends on the LAN delivering multicast traffic and does not
cross Tailscale or most routed networks. Cellular/Tailscale endpoint changes
outside mDNS reach remain unsupported by this recovery path. Simultaneous
phones are covered only to the extent observed above; no attempt was made to
pair or control the second advertiser. The accessibility timeout's root cause
was not isolated because it lay outside the rediscovery path and the foreground
read had already passed on the same implementation before the browse-window
tuning.
