import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, value } from './fixture.mjs';
import { pairingNative } from './support/pairing-native.mjs';
import { usbInventory } from './support/usb-inventory.mjs';

// The person approves through the MCP client (elicitation); Poki shows no dialog of its own.
test('Remote clipboard reads use the paired tunnel only after approval', async t => {
  const sample = 'https://example.invalid/article';
  const f = await fixture(t, { beforeStart: async dir => {
    await mkdir(join(dir, 'state'));
    await writeFile(join(dir, 'state/remote-devices.json'), JSON.stringify([{ id: 'remote-phone', config_path: join(dir, 'remote.json') }]));
    await writeFile(join(dir, 'build/simulator'), `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const request = JSON.parse(readFileSync(0, 'utf8'));
if (request.op !== 'image_types') process.exit(1);
console.log(JSON.stringify({ contains_image: request.types.includes('public.png') }));
`, { mode: 0o755 });
    await writeFile(join(dir, 'build/poki-native'), `#!/usr/bin/env node
${usbInventory}import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
if (process.argv[2] !== '--remote-server') process.exit(1);
const server = createServer(socket => {
  socket.write(JSON.stringify({pid:process.pid})+'\\n');
  createInterface({input:socket}).once('line', line => {
    const { op, action } = JSON.parse(line);
    appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({op, action})+'\\n');
    const reply = op === 'disconnect' ? {disconnected:true}
      : op === 'pasteboard' && action === 'get' ? {text:${JSON.stringify(sample)}}
      : op === 'pasteboard' && action === 'items' ? {items:[{uti:'public.utf8-plain-text'},{uti:'public.png'}]}
      : {transport_error:true,error:'Unexpected native request'};
    socket.end(JSON.stringify(reply)+'\\n');
    if (op === 'disconnect') server.close();
  });
});
server.listen(process.argv[4], () => console.log(JSON.stringify({ready:true})));
`, { mode: 0o755 });
  }});
  const args = { device: 'remote-phone' };
  let approve = false;
  const client = await f.connect(undefined, 'approver', { elicitation: async () => approve ? { action: 'accept', content: { confirm: true } } : { action: 'decline' } });
  try {
    const denied = await client.call('get_clipboard', args);
    assert.equal(denied.isError, true);
    assert.equal(value(denied).executed, false);
    const clipboardCalls = async () => (await f.events()).filter(e => e.op === 'pasteboard').map(e => e.action);
    assert.deepEqual(await clipboardCalls(), []);
    approve = true;
    const allowed = await client.call('get_clipboard', args);
    assert.ok(!allowed.isError, JSON.stringify(allowed));
    assert.deepEqual(value(allowed), {
      text: sample, contains_image: true, types: ['public.utf8-plain-text', 'public.png'],
      approval: { mode: 'ask-human', approved_by: 'human', asked_through: 'mcp-elicitation' },
    });
    const write = await client.call('set_clipboard', { ...args, text: 'fixture' });
    assert.equal(write.isError, true);
    assert.match(JSON.stringify(write), /unavailable over RemotePairing/);
    assert.deepEqual(await clipboardCalls(), ['get', 'items']);
    assert.ok(!(await f.events()).some(e => e.args?.includes('pasteboard')), 'no local pasteboard fallback');
    assert.ok(!(await f.events()).some(e => e.dialog), 'no dialog program ran');
  } finally {
    await f.call('disconnect_device', args);
  }
});

test('Remote screen capture survives observation cancellation and daemon restart after new connections are refused', async t => {
  const f = await fixture(t, { beforeStart: async dir => {
    await mkdir(join(dir, 'state'));
    await writeFile(join(dir, 'state/remote-devices.json'), JSON.stringify([{ id: 'remote-phone', config_path: join(dir, 'remote.json') }]));
    await writeFile(join(dir, 'build/poki-native'), `#!/usr/bin/env node
${usbInventory}import { createInterface } from 'node:readline';
import { createServer } from 'node:net';
import { appendFileSync, copyFileSync, existsSync, writeFileSync } from 'node:fs';
const gate = process.env.FIXTURE_STATE + '.connected';
if (process.argv[2] !== '--remote-server' || existsSync(gate)) process.exit(1);
writeFileSync(gate, 'new connections refused');
writeFileSync(process.env.FIXTURE_STATE + '.pid', String(process.pid));
const server = createServer(socket => {
  socket.write(JSON.stringify({pid:process.pid})+'\\n');
  createInterface({input:socket}).once('line', line => {
    const request = JSON.parse(line);
    appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({op:request.op})+'\\n');
    let response;
    if (request.op === 'screenshot') { copyFileSync(process.env.FIXTURE_IMAGE, request.path); response={saved:true}; }
    else if (request.op === 'ax_tree') return;
    else if (request.op === 'device_info') response={scale:1,properties:{}};
    else if (request.op === 'disconnect') { response={disconnected:true}; server.close(); }
    else response={isError:true,error:'Unsupported fixture request'};
    socket.end(JSON.stringify(response)+'\\n');
  });
});
server.listen(process.argv[4], () => console.log(JSON.stringify({ready:true})));
`, { mode: 0o755 });
  }});
  t.after(async () => {
    const pid = Number(await readFile(join(f.dir, 'fixture.json.pid'), 'utf8').catch(() => ''));
    if (pid > 1) { try { process.kill(pid, 'SIGTERM'); } catch {} }
  });
  const args = { device: 'remote-phone' };
  const first = await f.call('take_screenshot', args);
  assert.ok(!first.isError, JSON.stringify(first));
  assert.ok(first.content.some(c => c.type === 'image'));
  const timedOut = await f.call('wait_for', { ...args, text: 'Missing text', timeout: 1 });
  assert.equal(timedOut.isError, true);
  assert.match(JSON.stringify(timedOut), /Observation deadline exceeded/);
  assert.ok((await f.events()).some(e => e.op === 'ax_tree'), 'the deadline interrupts an accessibility request');
  const afterTimeout = await f.call('take_screenshot', args);
  assert.ok(!afterTimeout.isError, JSON.stringify(afterTimeout));
  assert.ok(afterTimeout.content.some(c => c.type === 'image'));
  await f.a.close();
  await f.daemon.stop();
  await f.startDaemon();
  const secondClient = await f.connect();
  const second = await secondClient.callTool({ name: 'take_screenshot', arguments: args });
  assert.ok(!second.isError, JSON.stringify(second));
  assert.ok(second.content.some(c => c.type === 'image'));
  const closed = await secondClient.callTool({ name: 'disconnect_device', arguments: args });
  assert.ok(!closed.isError, JSON.stringify(closed));
});


for (const change of ['updated binary', 'legacy helper without a build stamp', 'another idle limit']) {
  test(`a detached RemotePairing helper is replaced before use: ${change}`, async t => {
    const f = await fixture(t, { beforeStart: async dir => {
      await mkdir(join(dir, 'state'));
      await writeFile(join(dir, 'state/remote-devices.json'), JSON.stringify([{ id: 'remote-phone', config_path: join(dir, 'remote.json') }]));
      await writeFile(join(dir, 'remote.json'), '{"id":"remote-phone"}');
      await writeFile(join(dir, 'pairing.json'), '{"remote":{}}');
      await writeFile(join(dir, 'build/poki-native'), pairingNative, { mode: 0o755 });
    }});
    await f.until(log => log.includes('"remote":"device_info"'));
    const starts = async () => (await f.events()).filter(e => e.helper === '--remote-server');
    const [old] = await starts();
    t.after(() => { try { process.kill(old.pid, 'SIGTERM'); } catch {} });
    await f.a.close();
    await f.daemon.stop();
    if (change === 'updated binary') await writeFile(join(f.dir, 'build/poki-native'), pairingNative + '\n// Updated build\n');
    else if (change === 'another idle limit') f.env.POKI_DEVICE_IDLE_MINUTES = '30';
    else await rm(old.args[1] + '.build', { force: true });
    await f.startDaemon();
    const client = await f.connect();
    try {
      await f.until(log => log.split('\n').filter(line => line.includes('"remote":"device_info"')).length >= 2);
      const helpers = await starts();
      assert.equal(helpers.length, 2, 'new daemon launched the updated helper');
      assert.notEqual(helpers[1].pid, old.pid);
      assert.throws(() => process.kill(old.pid, 0), { code: 'ESRCH' });
    } finally {
      await client.call('disconnect_device', { device: 'remote-phone' });
    }
  });
}

test('the daemon warms remote helpers at startup so the first device call does not pay for session setup', async t => {
  const f = await fixture(t, { beforeStart: async dir => {
    await mkdir(join(dir, 'state'));
    await writeFile(join(dir, 'state/remote-devices.json'), JSON.stringify([{ id: 'remote-phone', config_path: join(dir, 'remote.json') }]));
    await writeFile(join(dir, 'build/poki-native'), `#!/usr/bin/env node
${usbInventory}import { createInterface } from 'node:readline';
import { createServer } from 'node:net';
import { appendFileSync, writeFileSync } from 'node:fs';
if (process.argv[2] !== '--remote-server') process.exit(1);
appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({helper:'started'})+'\\n');
writeFileSync(process.env.FIXTURE_STATE + '.pid', String(process.pid));
const server = createServer(socket => {
  socket.write(JSON.stringify({pid:process.pid})+'\\n');
  createInterface({input:socket}).once('line', line => {
    const request = JSON.parse(line);
    appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({op:request.op})+'\\n');
    socket.end(JSON.stringify(request.op === 'device_info' ? {scale:1,properties:{}} : {isError:true,error:'Unsupported fixture request'})+'\\n');
  });
});
server.listen(process.argv[4], () => console.log(JSON.stringify({ready:true})));
`, { mode: 0o755 });
  }});
  t.after(async () => {
    const pid = Number(await readFile(join(f.dir, 'fixture.json.pid'), 'utf8').catch(() => ''));
    if (pid > 1) { try { process.kill(pid, 'SIGTERM'); } catch {} }
  });
  // No tool call has been made: startup alone must have started the
  // helper and opened its device session with a device_info request.
  await f.until(log => log.includes('"helper":"started"'));
  await f.until(log => log.includes('"op":"device_info"'));
  assert.ok((await f.events()).some(e => e.helper === 'started'));
});

test('a RemotePairing helper that lost Local Network access on macOS gets an action naming the Poki daemon to stop', async () => {
  const { blockedAction } = await import('../src/device.mjs');
  const device = { id: 'remote-phone', remote: '/state/remote/remote-phone/config.json' };
  const usual = 'Keep the iPhone unlocked and check its configured address. For Bonjour, keep both devices on the same LAN; for Tailscale, keep both connected and return the iPhone to Wi-Fi to establish a new session.';
  // The helper's error for "No route to host" on macOS (native/bridge/src/remote.rs).
  const stale = 'Remote pairing is unreachable ([fe80::1%en0]:49152: No route to host (os error 65)). Keep the iPhone unlocked and check its configured address or Bonjour name; for Tailscale, keep both devices connected. If other programs on this Mac reach the iPhone, the Poki service may have lost macOS Local Network access after the app that started it quit: stop the Poki daemon and this RemotePairing helper (pid 4242); both start again on the next call.';
  const action = blockedAction(device, stale, 'darwin', 777);
  assert.match(action, /lost macOS Local Network access after the app that started it quit/);
  assert.match(action, /Stop the Poki daemon \(pid 777\) and the RemotePairing helper the error names; both start again on the next call\./);
  assert.ok(action.endsWith(usual));
  // Linux, and other failures, keep the usual action.
  assert.equal(blockedAction(device, stale, 'linux', 777), usual);
  assert.equal(blockedAction(device, 'Remote pairing is unreachable (192.0.2.10:49152: Connection refused (os error 61)).', 'darwin', 777), usual);
  assert.equal(blockedAction({ id: 'usb-phone' }, stale, 'darwin', 777), 'Keep the device connected and unlocked, trust this Mac, and enable Developer Mode / UI Automation.');
});

test('a RemotePairing port change is verified through rediscovery and the device helper is rebuilt', async t => {
  const f = await fixture(t, { beforeStart: async dir => {
    await mkdir(join(dir, 'state'));
    await writeFile(join(dir, 'state/remote-devices.json'), JSON.stringify([{ id: 'remote-phone', config_path: join(dir, 'remote.json') }]));
    await writeFile(join(dir, 'remote.json'), JSON.stringify({ id: 'remote-phone', host: '192.0.2.10', port: 49152, pairing_file: join(dir, 'pairing.plist') }));
    await writeFile(join(dir, 'pairing.plist'), 'fixture pairing record');
    await writeFile(join(dir, 'pairing.json'), JSON.stringify({ remote: { availablePort: 49152 } }));
    await writeFile(join(dir, 'build/poki-native'), pairingNative, { mode: 0o755 });
  }});
  const args = { device: 'remote-phone' };
  try {
    await f.until(log => log.includes('"remote":"device_info"'));
    const starts = async () => (await f.events()).filter(e => e.helper === '--remote-server');
    const [old] = await starts();
    assert.equal((await starts()).length, 1);
    // The phone now listens on 60293. The registered config still holds 49152, as it does
    // when iOS changes the RemotePairing port without changing the phone's address.
    await writeFile(join(f.dir, 'pairing.json'), JSON.stringify({ remote: { availablePort: 60293 } }));
    const recovered = await f.call('get_foreground_app', args);
    assert.ok(!recovered.isError, JSON.stringify(recovered));
    assert.match(JSON.stringify(recovered), /com\.fixture\.App/);
    const saved = JSON.parse(await readFile(join(f.dir, 'remote.json'), 'utf8'));
    assert.equal(saved.host, '192.0.2.10');
    assert.equal(saved.port, 60293);
    assert.equal(saved.pairing_file, join(f.dir, 'pairing.plist'));
    const events = await f.events();
    assert.equal(events.filter(e => e.helper === '--rediscover-remote').length, 1);
    const helpers = events.filter(e => e.helper === '--remote-server');
    assert.equal(helpers.length, 2, 'the helper holding the stale port was replaced');
    assert.notEqual(helpers[1].pid, old.pid);
    assert.throws(() => process.kill(old.pid, 0), { code: 'ESRCH' });
    const again = await f.call('get_foreground_app', args);
    assert.ok(!again.isError, JSON.stringify(again));
    assert.equal((await f.events()).filter(e => e.helper === '--rediscover-remote').length, 1, 'the rebuilt helper does not rediscover again');

    // An address change is recovered the same way. The helper that was just rebuilt still holds
    // 192.0.2.10 and therefore becomes stale even though its port is still correct.
    await writeFile(join(f.dir, 'pairing.json'), JSON.stringify({ remote: { availableHost: '192.0.2.20', availablePort: 60293 } }));
    const changedAddress = await f.call('get_foreground_app', args);
    assert.ok(!changedAddress.isError, JSON.stringify(changedAddress));
    const moved = JSON.parse(await readFile(join(f.dir, 'remote.json'), 'utf8'));
    assert.equal(moved.host, '192.0.2.20');
    assert.equal(moved.port, 60293);
    const afterMove = await f.events();
    assert.equal(afterMove.filter(e => e.helper === '--rediscover-remote').length, 2);
    assert.equal(afterMove.filter(e => e.helper === '--remote-server').length, 3, 'the first replacement is retired after the address changes');
  } finally {
    await f.call('disconnect_device', args).catch(() => {});
  }
});

test('a structured not-sent input connection failure is rediscovered and retried once', async t => {
  const f = await fixture(t, { beforeStart: async dir => {
    await mkdir(join(dir, 'state'));
    await writeFile(join(dir, 'state/remote-devices.json'), JSON.stringify([{ id: 'remote-phone', config_path: join(dir, 'remote.json') }]));
    await writeFile(join(dir, 'remote.json'), JSON.stringify({ id: 'remote-phone', host: '192.0.2.10', port: 49152, pairing_file: join(dir, 'pairing.plist') }));
    await writeFile(join(dir, 'pairing.plist'), 'fixture pairing record');
    await writeFile(join(dir, 'pairing.json'), JSON.stringify({ remote: { availablePort: 49152 } }));
    await writeFile(join(dir, 'build/poki-native'), pairingNative, { mode: 0o755 });
  }});
  const args = { device: 'remote-phone' };
  try {
    await f.until(log => log.includes('"remote":"device_info"'));
    await writeFile(join(f.dir, 'pairing.json'), JSON.stringify({ remote: { availablePort: 60293 } }));
    // In a batch, press_key sends input without first doing a user-facing screen read. The stale
    // helper therefore answers with Rust's structured not-sent outcome rather than transport_error.
    const recovered = await f.call('batch_commands', { ...args, commands: [{ tool: 'press_key', arguments: { key: 'return' } }] });
    assert.ok(!recovered.isError, JSON.stringify(recovered));
    const events = await f.events();
    assert.equal(events.filter(e => e.helper === '--rediscover-remote').length, 1);
    assert.equal(events.filter(e => e.remote === 'key').length, 2, 'the first key was not sent, so exactly one retry is safe');
    assert.equal(events.filter(e => e.helper === '--remote-server').length, 2, 'the stale input helper was replaced');
    const saved = JSON.parse(await readFile(join(f.dir, 'remote.json'), 'utf8'));
    assert.equal(saved.port, 60293);
  } finally {
    await f.call('disconnect_device', args).catch(() => {});
  }
});

test('cancelling a caller stops its rediscovery wait without replacing the cancellation', async t => {
  const f = await fixture(t, { beforeStart: async dir => {
    await mkdir(join(dir, 'state'));
    await writeFile(join(dir, 'state/remote-devices.json'), JSON.stringify([{ id: 'remote-phone', config_path: join(dir, 'remote.json') }]));
    await writeFile(join(dir, 'remote.json'), JSON.stringify({ id: 'remote-phone', host: '192.0.2.10', port: 49152, pairing_file: join(dir, 'pairing.plist') }));
    await writeFile(join(dir, 'pairing.plist'), 'fixture pairing record');
    await writeFile(join(dir, 'pairing.json'), JSON.stringify({ remote: { availablePort: 49152 } }));
    await writeFile(join(dir, 'build/poki-native'), pairingNative, { mode: 0o755 });
  }});
  const args = { device: 'remote-phone' };
  try {
    await f.until(log => log.includes('"remote":"device_info"'));
    await writeFile(join(f.dir, 'pairing.json'), JSON.stringify({
      remote: { availablePort: 60293 },
      rediscovery: { delayMs: 2500, noService: true },
    }));
    const started = performance.now();
    const timedOut = await f.call('wait_for', { ...args, text: 'Missing text', timeout: 1 });
    const elapsed = performance.now() - started;
    assert.equal(timedOut.isError, true, JSON.stringify(timedOut));
    assert.match(JSON.stringify(timedOut), /Observation deadline exceeded/);
    assert.doesNotMatch(JSON.stringify(timedOut), /No _remotepairing\._tcp Bonjour service was discovered/);
    assert.ok(elapsed < 2200, `waiter did not hold the caller for delayed rediscovery (${elapsed}ms)`);
    // The shared native probe may finish after this caller is gone; let it exit before cleanup.
    await new Promise(resolve => setTimeout(resolve, 1800));
  } finally {
    await f.call('disconnect_device', args).catch(() => {});
  }
});

for (const [name, rediscovery, pattern] of [
  ['no Bonjour service is discovered', { noService: true }, /No _remotepairing\._tcp Bonjour service was discovered/],
  ['Bonjour candidates reject the saved pairing record', { pairingFailure: true }, /none accepted the saved RemotePairing record/],
  ['a verified endpoint is not service-ready', { result: { rediscovered: false, reason: 'service_not_ready', error: 'A Bonjour candidate was reached, but its device services were not ready.' } }, /device services were not ready/],
]) {
  test(`rediscovery failure keeps the pairing cache and explains why: ${name}`, async t => {
    const f = await fixture(t, { beforeStart: async dir => {
      await mkdir(join(dir, 'state'));
      await writeFile(join(dir, 'state/remote-devices.json'), JSON.stringify([{ id: 'remote-phone', config_path: join(dir, 'remote.json') }]));
      await writeFile(join(dir, 'remote.json'), JSON.stringify({ id: 'remote-phone', host: '192.0.2.10', port: 49152, pairing_file: join(dir, 'pairing.plist') }));
      await writeFile(join(dir, 'pairing.plist'), 'fixture pairing record');
      await writeFile(join(dir, 'pairing.json'), JSON.stringify({ remote: { availablePort: 49152 } }));
      await writeFile(join(dir, 'build/poki-native'), pairingNative, { mode: 0o755 });
    }});
    const args = { device: 'remote-phone' };
    try {
      await f.until(log => log.includes('"remote":"device_info"'));
      await writeFile(join(f.dir, 'pairing.json'), JSON.stringify({ remote: { availablePort: 60293 }, rediscovery }));
      const failed = await f.call('get_device_info', args);
      assert.equal(failed.isError, true, JSON.stringify(failed));
      const text = JSON.stringify(failed);
      assert.match(text, /Connection refused/);
      assert.match(text, pattern);
      const saved = JSON.parse(await readFile(join(f.dir, 'remote.json'), 'utf8'));
      assert.equal(saved.port, 49152, 'an unverified or absent endpoint never replaces the cache');
      const events = await f.events();
      assert.equal(events.filter(e => e.helper === '--rediscover-remote').length, 1);
      assert.equal(events.filter(e => e.helper === '--remote-server').length, 1, 'the old helper is left alone when rediscovery fails');
    } finally {
      await f.call('disconnect_device', args).catch(() => {});
    }
  });
}
