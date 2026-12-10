import { usbInventory } from './usb-inventory.mjs';

// A stand-in for build/poki-native in both modes the pairing flow starts, for tests and for the
// view harness (test/support/view-host.mjs). Its behavior comes from pairing.json next to
// FIXTURE_STATE; every helper start and request is logged to FIXTURE_LOG.
// --list-usb: answers like test/fixture.mjs's helper.
// --pair-host: plays `pairHost`, waiting at each `await` step until that file exists next to
//   FIXTURE_STATE; on SIGTERM prints a cancelled event and exits 1, as pair_host.rs does.
// --remote-server: answers device_info, ddi_status, install_ddi and disconnect from `remote`; with
//   `remote.video` (a JSON file of { key, config, data } frames, base64), also media_subscribe
//   (those frames in a loop, 10 a second, in the helper's binary format), media_keyframe and
//   the input ops the screen view sends (logged, answered as sent). While \`remote.streamDown\` is
//   set, the phone's media session is down behind the open subscription: no frames, and a
//   subscriber that asked for status gets a down record, then a live record and a key frame when
//   it is cleared. \`remote.stillScreen\` sends nothing and no status, as a still screen on a live session.
//   \`remote.inputDelayMs\` holds every input's answer back that long.
export const pairingNative = `#!/usr/bin/env node
${usbInventory}import { appendFileSync, copyFileSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
const log = event => appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(event) + '\\n');
const config = () => JSON.parse(readFileSync(join(dirname(process.env.FIXTURE_STATE), 'pairing.json'), 'utf8'));
const mode = process.argv[2];
log({ helper: mode, args: process.argv.slice(3), pid: process.pid });
if (mode === '--pair-host') {
  const [, , , hostState, output, name] = process.argv;
  process.on('SIGTERM', () => { log({ helper: 'pair-host-sigterm', pid: process.pid }); console.log(JSON.stringify({ event: 'cancelled' })); process.exit(1); });
  for (const step of config().pairHost) {
    if (step.await) { const gate = join(dirname(process.env.FIXTURE_STATE), step.await); while (!existsSync(gate)) await new Promise(r => setTimeout(r, 20)); rmSync(gate, { force: true }); continue; }
    if (step.fail) { console.error(step.fail); process.exit(1); }
    if (step.event === 'paired') writeFileSync(output, 'pairing record for ' + name);
    console.log(JSON.stringify(step));
  }
  process.exit(0);
}
if (mode === '--rediscover-remote') {
  const configPath = process.argv[3];
  const behavior = config().rediscovery ?? {};
  const finish = result => { console.log(JSON.stringify(result, null, 2)); process.exit(0); };
  if (behavior.fail) { console.error(behavior.fail); process.exit(1); }
  if (behavior.invalid) { console.log('not json'); process.exit(0); }
  if (behavior.delayMs) await new Promise(resolve => setTimeout(resolve, Number(behavior.delayMs)));
  if (behavior.result) finish(behavior.result);
  if (behavior.pairingFailure) finish({ rediscovered: false, reason: 'pairing_verification_failed', error: 'Bonjour services were discovered, but none accepted the saved RemotePairing record.' });
  if (behavior.noService) finish({ rediscovered: false, reason: 'no_bonjour_service', error: 'No _remotepairing._tcp Bonjour service was discovered.' });
  const remote = config().remote ?? {};
  if (!Number.isInteger(remote.availablePort)) finish({ rediscovered: false, reason: 'no_bonjour_service', error: 'No _remotepairing._tcp Bonjour service was discovered.' });
  const deviceConfig = JSON.parse(readFileSync(configPath, 'utf8'));
  deviceConfig.host = remote.availableHost ?? deviceConfig.host ?? '192.0.2.10';
  deviceConfig.port = remote.availablePort;
  writeFileSync(configPath, JSON.stringify(deviceConfig));
  finish({ rediscovered: true, host: deviceConfig.host, port: deviceConfig.port, bonjour_host: 'fixture.local', identity: 'pair_verify', services: 1, candidates: 1, attempts: 1 });
}
if (mode === '--remote-server') {
  let deviceConfig = {};
  try { deviceConfig = JSON.parse(readFileSync(process.argv[3], 'utf8')); } catch {}
  const staleEndpoint = () => {
    const remote = config().remote ?? {};
    return (Number.isInteger(remote.availablePort) && deviceConfig.port !== remote.availablePort)
      || (typeof remote.availableHost === 'string' && deviceConfig.host !== remote.availableHost);
  };
  let installed = false, busy = false, reconnected = false;
  const server = createServer(socket => {
    // Like the Rust helper, which serves one request at a time: while busy, nobody is greeted.
    if (busy) return;
    socket.on('error', () => {});
    socket.write(JSON.stringify({ pid: process.pid }) + '\\n');
    createInterface({ input: socket }).once('line', line => {
      const request = JSON.parse(line);
      log({ remote: request.op, request });
      const remote = config().remote ?? {};
      if (staleEndpoint() && request.op !== 'disconnect') {
        const error = 'Remote pairing is unreachable (' + deviceConfig.host + ':' + deviceConfig.port + ': Connection refused (os error 111)).';
        // Rust reports input that provably never reached the phone as a structured not-sent
        // outcome, not transport_error. Reads use the transport-error shape.
        const input = ['tap', 'long_press', 'drag', 'pinch', 'button', 'key', 'type_keys', 'type_text', 'enter_passcode', 'launch_app'].includes(request.op);
        socket.end(JSON.stringify(input
          ? { isError: true, outcome: 'not_sent', stop_reason: 'error', sent: false, screen_change_verified: false, reason: 'remote_connection_failed', error, instruction: 'Nothing reached the iPhone. Keep it connected and unlocked, then retry.' }
          : { transport_error: true, reason: 'remote_connection_failed', error }) + '\\n');
        return;
      }
      // hangInstall: an installation that never finishes and keeps the helper busy.
      if (request.op === 'install_ddi' && remote.hangInstall) { busy = true; return; }
      if (request.op === 'media_subscribe' && remote.video) {
        const frames = JSON.parse(readFileSync(remote.video, 'utf8'));
        socket.write(JSON.stringify({ subscribed: true, codec: 'hevc', width: 180, height: 390, status: request.status === true }) + '\\n');
        let seq = 0, at = 0, down = false;
        const status = value => {
          if (request.status !== true) return;
          const body = Buffer.from(JSON.stringify(value)), out = Buffer.alloc(23 + body.length);
          out.writeUInt32BE(19 + body.length, 0); out[4] = 8; body.copy(out, 23);
          socket.write(out);
        };
        const timer = setInterval(() => {
          const outage = Boolean(config().remote?.streamDown);
          if (outage && !down) { down = true; status({ media: 'down', error: 'The iPhone\\'s screen video stopped. Remote pairing is unreachable (192.0.2.10:49152: No route to host (os error 65)).' }); }
          if (outage) return;
          // stillScreen: the phone's session is up and the screen does not change, so it sends nothing.
          if (config().remote?.stillScreen) return;
          // Back: live first, then the new session's key frame.
          if (down) { down = false; at = 0; status({ media: 'live' }); }
          const frame = frames[at % frames.length], parameters = Buffer.from(frame.config ?? '', 'base64'), data = Buffer.from(frame.data, 'base64');
          at++; seq++;
          const out = Buffer.alloc(23 + parameters.length + data.length);
          out.writeUInt32BE(19 + parameters.length + data.length, 0); out[4] = (frame.key ? 1 : 0) | (frame.config ? 2 : 0) | (at === 1 ? 4 : 0);
          out.writeBigUInt64BE(BigInt(seq), 5); out.writeBigUInt64BE(BigInt(seq * 100000), 13); out.writeUInt16BE(parameters.length, 21);
          parameters.copy(out, 23); data.copy(out, 23 + parameters.length);
          socket.write(out);
        }, 100);
        socket.on('close', () => { clearInterval(timer); log({ remote: 'media_unsubscribed' }); });
        socket.on('error', () => {});
        return;
      }
      if (request.op === 'enter_passcode') {
        // refusePasscode: the lock screen's entry is not in front, so nothing is entered.
        socket.end(JSON.stringify(remote.passcodeRefusal
          ? { isError: true, outcome: 'not_sent', stop_reason: 'error', sent: false, screen_change_verified: false, error: 'Nothing was entered: the app in front is not the lock screen.', instruction: "Nothing was typed. Bring up the lock screen's passcode entry and call enter_passcode again." }
          : { sent: true, screen_change_verified: false, unlock_verified: false, instruction: 'The passcode was typed on the lock screen. Check the screen for the result before reporting success; do not automatically retry.' }) + '\\n');
        return;
      }
      if (['tap', 'long_press', 'drag', 'pinch', 'button', 'key', 'type_keys', 'type_text', 'media_keyframe'].includes(request.op)) {
        const answer = () => socket.end(JSON.stringify(request.op === 'media_keyframe' ? { requested: true, subscribers: 1 } : { sent: true, screen_change_verified: false }) + '\\n');
        socket.on('error', () => {});
        if (request.op === 'media_keyframe' || !remote.inputDelayMs) answer(); else setTimeout(answer, Number(remote.inputDelayMs));
        return;
      }
      const reply = request.op === 'disconnect' ? { disconnected: true }
        : request.op === 'device_info' ? { scale: 1, properties: { DeviceName: config().names?.[JSON.parse(readFileSync(process.argv[3], 'utf8')).id] ?? 'Wireless iPhone', ProductType: 'iPhone17,1', ProductVersion: '27.0' } }
        // displayAfterReconnect: an image mounted another way, which only a new handshake shows.
        : request.op === 'ddi_status' ? { display_service: installed || Boolean(remote.displayService) || (Boolean(remote.displayAfterReconnect) && reconnected), cryptexd: true, ddi: installed ? { identifier: 'com.apple.MobileAsset.DDI', version: '27B52' } : null }
        : request.op === 'reconnect' ? (reconnected = true, { connected: true, transport: 'remote_pairing' })
        : request.op === 'tap' ? { sent: true, screen_change_verified: false }
        : request.op === 'screenshot' ? (copyFileSync(process.env.FIXTURE_IMAGE, request.path), { saved: true })
        : request.op === 'ax_tree' ? { elements: [], foreground_app: { pid: 4242, bundle_id: 'com.fixture.App', name: 'Fixture App' } }
        : request.op === 'install_ddi' ? (remote.install ?? (installed = true, { installed: true, display_service: true, ddi: { identifier: 'com.apple.MobileAsset.DDI', version: '27B52' } }))
        : { transport_error: true, error: 'Unexpected native request ' + request.op };
      // installDelayMs: a slow installation, so the view's "Preparing developer services" step lasts.
      // tapDelayMs: a tap that holds the device for a while.
      const delay = request.op === 'install_ddi' ? Number(remote.installDelayMs ?? 0) : request.op === 'tap' ? Number(remote.tapDelayMs ?? 0) : 0;
      setTimeout(() => {
        socket.end(JSON.stringify(reply) + '\\n');
        // exitDelayMs: like the Rust helper, it answers first, then releases its session and removes
        // its socket file before exiting.
        if (request.op === 'disconnect') server.close(() => setTimeout(() => { try { rmSync(process.argv[4], { force: true }); } catch {} process.exit(0); }, Number(remote.exitDelayMs ?? 0)));
      }, delay);
    });
  });
  // startDelayMs: a helper slow to come up.
  setTimeout(() => server.listen(process.argv[4], () => console.log(JSON.stringify({ ready: true }))), Number(config().remote?.startDelayMs ?? 0));
} else if (mode !== '--pair-host') process.exit(1);
`;
