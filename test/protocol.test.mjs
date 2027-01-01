import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { root } from '../src/config.mjs';
import { hidPoint } from '../src/device.mjs';
import { fixture, value } from './fixture.mjs';

test('fill asks for a daemon restart after native or JavaScript updates and recovers after restart', async t => {
  for (const updated of ['native', 'JavaScript']) await t.test(updated, async t => {
    let currentInteraction;
    const f = await fixture(t, { beforeStart: async dir => {
      const file = join(dir, 'src/interaction.mjs');
      currentInteraction = await readFile(file, 'utf8');
      const legacy = currentInteraction.replace('target: { object_id, role: here.role ?? here.type, label, placeholder, value }', 'x: 30, y: 50');
      assert.notEqual(legacy, currentInteraction, 'The fixture must reproduce the old fill request.');
      await writeFile(file, legacy);
    } });
    await f.set({ phone: { keyboard: true, rows: [{ id: 'name-field', placeholder: 'Name', value: '', editing: true, up: 40, down: 40 }] } });
    const before = await f.call('fill', { field: 'Name', text: 'before update' });
    assert.ok(!before.isError, JSON.stringify(before));
    if (updated === 'native') {
      const file = join(f.dir, 'build/poki-native');
      const program = await readFile(file, 'utf8');
      await writeFile(file, program.replace("if(state.block===req.op)", "if(req.op==='type_text'&&'x' in req){console.error('unknown field `x`, expected one of `text`, `clear`, `submit`, `target`');process.exit(1);}\n if(state.block===req.op)"));
    } else await writeFile(join(f.dir, 'src/interaction.mjs'), currentInteraction);

    const result = await f.call('fill', { field: 'Name', text: 'after update' });
    const reply = result.content.find(c => c.type === 'text').text;
    t.diagnostic(`${updated} update: ${reply}`);
    assert.equal(result.isError, true);
    assert.match(reply, /service is running old code.*restart.*npm start/i);
    assert.doesNotMatch(reply, /unknown field|missing field/);
    assert.ok(!reply.includes(f.dir), 'The restart instruction must not expose a local path.');

    await f.daemon.stop();
    await writeFile(join(f.dir, 'src/interaction.mjs'), currentInteraction);
    await f.startDaemon();
    const recovered = await f.call('fill', { field: 'Name', text: 'after restart' });
    assert.ok(!recovered.isError, JSON.stringify(recovered));
    assert.equal(value(recovered).text_verified, true);
    const screen = value(await f.call('list_elements'));
    assert.equal(screen.elements.find(e => e.type === 'TextField').value, 'after restart');
    t.diagnostic(`${updated} update after restart: field value="after restart"`);
  });
});

test('stdio reaches the authenticated local MCP service and rejects an absent device', { timeout: 20000 }, async t => {
    const f = await fixture(t, { staleNative: true }), client = f.a;
    assert.equal(f.stderr.trim().split('\n').length, 1);
    assert.match(f.stderr, /older than its source/);
    const endpoint = JSON.parse(await readFile(join(f.dir, 'state/mcp.json'), 'utf8'));
    assert.equal((await stat(join(f.dir, 'state/mcp.json'))).mode & 0o777, 0o600);
    assert.equal((await fetch(endpoint.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
    assert.equal((await fetch(endpoint.url, { method: 'POST', headers: { Authorization: `Bearer ${endpoint.token}`, Origin: 'https://example.com', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await fetch(endpoint.url, { method: 'POST', headers: { Authorization: `Bearer ${endpoint.token}`, 'Content-Type': 'application/json' }, body: '{}' })).status, 400);
    assert.equal(client.getServerVersion().name, 'poki-mcp');
    assert.equal(client.getServerVersion().version, '0.2.0');
    assert.match(client.getInstructions(), /batch_commands/);
    const httpClient = new Client({ name: 'discovery-contract', version: '1' });
    try {
      await httpClient.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), { requestInit: { headers: { Authorization: `Bearer ${endpoint.token}`, 'x-poki-mcp-session': 'discovery-contract' } } }));
      for (const transportClient of [client, httpClient]) {
        const { tools } = await transportClient.listTools();
        t.diagnostic(`default tools/list: ${tools.length} tools, ${JSON.stringify({ tools }).length} characters`);
        assert.deepEqual(tools.map(tool => tool.name).sort(), [
          'poki_mcp_status', 'list_devices', 'list_elements', 'take_screenshot',
          'get_foreground_app', 'launch_app', 'open_url', 'tap', 'tap_text', 'fill', 'type_text',
          'scroll', 'swipe', 'press_key', 'go_back', 'wait_for', 'handle_alert', 'batch_commands',
          'long_press', 'double_tap', 'drag', 'hide_keyboard', 'press_button', 'enter_passcode',
          'scroll_to', 'terminate_app', 'pinch', 'list_apps', 'get_clipboard', 'set_screenshot_mode',
          'pair_device', 'pairing_status', 'pairing_cancel', 'unpair_device',
          'show_screen', 'screen_open', 'screen_read', 'screen_close', 'screen_keyframe', 'screen_input', 'screen_takeover', 'screen_rtc_config', 'screen_rtc_offer',
          'save_passcode', 'passcode_set', 'passcode_clear',
        ].sort());
        const status = await transportClient.callTool({ name: 'poki_mcp_status', arguments: {} });
        assert.ok(!status.isError);
        const statusValue = JSON.parse(status.content[0].text);
        assert.equal(typeof statusValue.devices, 'number');
        assert.equal(statusValue.total_tools, 80);
        assert.equal(statusValue.implementation, 'Poki MCP 0.2.0');
        assert.equal(statusValue.commit, 'unknown', 'A packaged copy outside Git must report unknown');
        assert.equal(statusValue.native_build, (await stat(join(f.dir, 'build/poki-native'))).mtime.toISOString());
        assert.equal(value(await transportClient.callTool({ name: 'wait', arguments: { device: 'fixture-phone', seconds: 0 } })).waited, 0);
      }
    } finally { await httpClient.close(); }
    const fullClient = await f.connect('all');
    const full = await fullClient.listTools();
    assert.equal(full.tools.length, 80);
    for (const tool of (await client.listTools()).tools) {
      assert.deepEqual(tool, full.tools.find(candidate => candidate.name === tool.name));
    }
    t.diagnostic(`all tools/list: ${full.tools.length} tools, ${JSON.stringify(full).length} characters`);
    // Every device tool names its device; there is no session selection to fall back on.
    const fullNames = full.tools.map(tool => tool.name);
    for (const gone of ['select_device']) assert.ok(!fullNames.includes(gone), `${gone} is gone`);
    await assert.rejects(client.callTool({ name: 'select_device', arguments: { device: 'fixture-phone' } }), /Tool select_device not found/);
    // show_screen and save_passcode without a device open their views, where the person picks the iPhone.
    for (const tool of full.tools.filter(tool => tool.inputSchema.properties?.device && !['list_devices', 'cancel_device', 'pair_device', 'show_screen', 'save_passcode'].includes(tool.name))) {
      assert.ok(tool.inputSchema.required?.includes('device'), `${tool.name} requires device`);
    }
    assert.deepEqual(full.tools.find(tool => tool.name === 'run_code').inputSchema.required.sort(), ['code', 'devices']);
    const unnamed = await client.callTool({ name: 'tap', arguments: { x: 10, y: 10 } });
    assert.equal(unnamed.isError, true);
    assert.match(unnamed.content[0].text, /device/);
    assert.equal((await f.events()).filter(event => event.op === 'tap').length, 0, 'a tap without device never reaches a phone');
    const listed = value(await client.callTool({ name: 'list_devices', arguments: {} }));
    assert.equal(listed.default, 'fixture-phone', 'a sole device is named as the default');
    const screen = value(await client.callTool({ name: 'list_elements', arguments: { device: 'fixture-phone' } }));
    assert.equal(screen.elements[0].label, 'First');
    assert.ok(!(await client.callTool({ name: 'tap', arguments: { device: 'fixture-phone', ref: screen.elements[0].ref } })).isError);
    assert.equal(value(await client.callTool({ name: 'list_elements', arguments: { device: 'fixture-phone' } })).elements[0].label, 'First');
    const unicode = await client.callTool({ name: 'type_text', arguments: { text: '中文', device: 'contract-test-absent-device' } });
    assert.equal(unicode.isError, true);
    assert.match(unicode.content[0].text, /No connected device is named "contract-test-absent-device"/);
    const stepDevice = await client.callTool({ name: 'batch_commands', arguments: { device: 'fixture-phone', commands: [{ tool: 'wait', arguments: { device: 'fixture-phone', seconds: 0 } }] } });
    assert.equal(stepDevice.isError, true);
    assert.match(stepDevice.content.map(c => c.text).join('\n'), /A step names no device/);
    const batch = await client.callTool({ name: 'batch_commands', arguments: { device: 'fixture-phone', commands: Array.from({ length: 30 }, () => ({ tool: 'wait', arguments: { seconds: 0 } })) } });
    assert.ok(!batch.isError);
    assert.equal(batch.content.filter(c => c.type === 'text' && c.text.includes('"waited"')).length, 30);
    const batchSteps = result => result.content.flatMap(block => {
      if (block.type !== 'text') return [];
      try { const value = JSON.parse(block.text); return typeof value.step === 'number' ? [value] : []; }
      catch { return []; }
    });
    const steps = batchSteps(batch);
    assert.equal(steps.length, 30);
    assert.ok(steps.every(step => Number.isFinite(step.elapsed_ms) && step.elapsed_ms >= 0));
    const stopped = await client.callTool({ name: 'batch_commands', arguments: { device: 'fixture-phone', commands: [{ tool: 'missing_tool' }, { tool: 'wait', arguments: { seconds: 0 } }] } });
    assert.equal(stopped.isError, true);
    assert.equal(stopped.content.filter(c => c.type === 'text' && c.text.includes('"waited"')).length, 0);
    const stoppedSteps = batchSteps(stopped);
    assert.equal(stoppedSteps.length, 1);
    assert.equal(stoppedSteps[0].isError, true);
    assert.ok(Number.isFinite(stoppedSteps[0].elapsed_ms) && stoppedSteps[0].elapsed_ms >= 0);
    const emptySubmit = await client.callTool({ name: 'type_text', arguments: { device: 'fixture-phone', text: '', submit: true } });
    assert.equal(emptySubmit.isError, true);
    assert.match(emptySubmit.content[0].text, /press_key/);
    const continued = await client.callTool({ name: 'batch_commands', arguments: { device: 'fixture-phone', stop_on_error: false, commands: [{ tool: 'wait', arguments: { seconds: 0 } }, { tool: 'missing_tool' }, { tool: 'batch_commands', arguments: { commands: [] } }, { tool: 'wait', arguments: { seconds: 0 } }] } });
    assert.equal(continued.isError, true);
    assert.equal(continued.content.filter(c => c.type === 'text' && c.text.includes('"waited"')).length, 2);
    const continuedSteps = batchSteps(continued);
    assert.deepEqual(continuedSteps.map(step => step.isError), [false, true, true, false]);
    assert.ok(continuedSteps.every(step => Number.isFinite(step.elapsed_ms) && step.elapsed_ms >= 0));
    assert.ok(continued.content.some(c => c.type === 'text' && c.text.includes('Nested batches are not supported')));

});

test('an all-profile HTTP service still lets each stdio client choose its own list', { timeout: 20000 }, async t => {
  const f = await fixture(t, { toolsProfile: 'all' });
  const endpoint = JSON.parse(await readFile(join(f.dir, 'state/mcp.json'), 'utf8'));
  const httpClient = new Client({ name: 'all-profile-contract', version: '1' });
  t.after(() => httpClient.close());
  await httpClient.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), {
    requestInit: { headers: { Authorization: `Bearer ${endpoint.token}`, 'x-poki-mcp-session': 'all-profile-contract' } },
  }));
  const full = await httpClient.listTools();
  assert.equal(full.tools.length, 80);
  assert.deepEqual(await f.a.listTools(), full);
  const defaultClient = await f.connect('');
  assert.equal((await defaultClient.listTools()).tools.length, 46);
  assert.deepEqual(await httpClient.listTools(), full);
  assert.equal(value(await defaultClient.callTool({ name: 'wait', arguments: { device: 'fixture-phone', seconds: 0 } })).waited, 0);
});

test('screenshot coordinates preserve HID corners and reject out-of-frame input', () => {
  assert.deepEqual(hidPoint(0, 0, 101, 201), [0, 0]);
  assert.deepEqual(hidPoint(100, 200, 101, 201), [65535, 65535]);
  assert.deepEqual(hidPoint(50, 100, 101, 201), [32768, 32768]);
  for (const [x, y] of [[-1, 0], [101, 0], [0, 201], [NaN, 0]]) {
    assert.throws(() => hidPoint(x, y, 101, 201), /Coordinates/);
  }
});

const endpointFile = f => join(f.dir, 'state/mcp.json');
const endpointOf = async f => JSON.parse(await readFile(endpointFile(f), 'utf8'));
const probe = f => f.call('wait', { seconds: 0 });

for (const samePort of [true, false]) {
  test(`a connected client keeps working when the service restarts on ${samePort ? 'the same port' : 'another port'} with a new token`, { timeout: 30000 }, async t => {
    const f = await fixture(t);
    assert.ok(!(await probe(f)).isError);
    const before = await endpointOf(f);
    await f.daemon.stop();
    await f.startDaemon(samePort ? before.port : 0);
    const after = await endpointOf(f);
    assert.notEqual(after.token, before.token);
    assert.equal(after.port === before.port, samePort);
    const result = await probe(f);
    assert.ok(!result.isError, result.content[0].text);
  });
}

for (const signal of ['SIGTERM', 'SIGKILL']) {
  test(`a connected client starts the service again after ${signal}, without printing the token`, { timeout: 30000 }, async t => {
    const f = await fixture(t);
    const { token, pid } = await endpointOf(f);
    await f.daemon.stop(signal);
    const back = await probe(f);
    assert.ok(!back.isError, back.content[0].text);
    assert.ok(!back.content[0].text.includes(token));
    assert.notEqual((await endpointOf(f)).pid, pid);
  });
}

test('a token the service still rejects after the re-read is reported without printing any token', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(f.dir, 'src/stdio.mjs')], env: f.env, stderr: 'pipe' });
  let stderr = '';
  transport.stderr.on('data', chunk => { stderr += chunk; });
  const client = new Client({ name: 'rejected-token', version: '1' });
  await client.connect(transport);
  t.after(() => client.close());
  const before = await endpointOf(f), wrong = 'f'.repeat(64);
  await f.daemon.stop();
  await f.startDaemon(before.port);
  const endpoint = await endpointOf(f);
  await writeFile(endpointFile(f), JSON.stringify({ ...endpoint, token: wrong }));
  const result = await client.callTool({ name: 'wait', arguments: { device: 'fixture-phone', seconds: 0 } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /rejected/);
  for (const text of [result.content[0].text, stderr]) for (const token of [before.token, endpoint.token, wrong]) assert.ok(!text.includes(token));
});

test('a call cut off by a restart is not sent again, because the phone may already have acted', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  await f.set({ block: 'key' });
  const pending = f.call('press_key', { key: 'return' });
  await f.until(log => log.includes('"op":"key"'));
  await f.startDaemon();
  await f.set({});
  await f.daemon.stop();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /may already/);
  assert.ok(!(await probe(f)).isError);
  assert.equal((await f.events()).filter(e => e.op === 'key').length, 1);
});

test('bin/call.mjs passes the device each call names, and a call without one is refused', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  await f.set({ simulatorOnly: true, simulatorBooted: true });
  const call = (...args) => spawnSync(process.execPath, [join(root, 'bin/call.mjs'), ...args], { env: f.env, encoding: 'utf8' });
  const listed = call('list_devices');
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout).default, 'fixture-sim');
  const named = call('get_foreground_app', '{"device":"fixture-sim"}');
  assert.equal(named.status, 0, named.stdout + named.stderr);
  const unnamed = call('get_foreground_app', '{}');
  assert.equal(unnamed.status, 1);
  assert.match(unnamed.stdout, /device/);
});

test('bin/setup says what to install for a missing prerequisite', { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'poki-setup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // The expected guidance follows the platform's own setup flow: the macOS
  // scenarios assert the Xcode and Homebrew wording, the Linux ones assert
  // the distribution-agnostic wording bin/setup prints there.
  const linux = process.platform === 'linux';
  const present = linux
    ? ['git', 'node', 'npm', 'cargo', 'rustc', 'ffmpeg', 'ffprobe', 'usbmuxd', 'tesseract', 'plistutil', 'zip', 'unzip']
    : ['git', 'node', 'npm', 'cargo', 'rustc', 'xcrun', 'xcodebuild', 'ffmpeg', 'ffprobe'];
  const scenarios = linux
    ? [['node', /Node\.js 24/], ['cargo', /rustup\.rs/], ['ffmpeg', /package manager/], ['plistutil', /property lists/]]
    : [['xcodebuild', /full Xcode/], ['node', /Node\.js 24/], ['cargo', /rustup\.rs/], ['ffmpeg', /brew install ffmpeg/]];
  for (const [missing, install] of scenarios) {
    const bin = join(dir, missing);
    await mkdir(bin);
    for (const tool of ['uname', 'dirname']) await symlink(`/usr/bin/${tool}`, join(bin, tool));
    for (const tool of present.filter(tool => tool !== missing)) await writeFile(join(bin, tool), '', { mode: 0o755 });
    const setup = spawnSync(join(root, 'bin/setup'), { env: { PATH: bin }, encoding: 'utf8' });
    assert.equal(setup.status, 1, missing);
    assert.match(setup.stderr, new RegExp(`Missing prerequisite: ${missing}\\.`));
    assert.match(setup.stderr, install);
  }
});

// usbmuxd serves only cabled iPhones and tesseract only OCR: a Linux host that reaches its phones
// through RemotePairing alone needs neither, so setup notes their absence and carries on. A stub
// uname takes the Linux branch on any host.
test('bin/setup on Linux notes a missing usbmuxd or tesseract without failing on it', { timeout: 20000 }, async t => {
  const bin = await mkdtemp(join(tmpdir(), 'poki-setup-optional-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  await writeFile(join(bin, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 });
  await symlink('/usr/bin/dirname', join(bin, 'dirname'));
  // plistutil stays missing too, so setup stops at the first prerequisite it does require.
  for (const tool of ['git', 'node', 'npm', 'cargo', 'rustc', 'ffmpeg', 'ffprobe', 'zip', 'unzip']) await writeFile(join(bin, tool), '', { mode: 0o755 });
  const setup = spawnSync(join(root, 'bin/setup'), { env: { PATH: bin }, encoding: 'utf8' });
  assert.equal(setup.status, 1);
  assert.match(setup.stderr, /Missing prerequisite: plistutil\./);
  assert.doesNotMatch(setup.stderr, /Missing prerequisite: (usbmuxd|tesseract)/);
  assert.match(setup.stderr, /Note: usbmuxd is not installed\. It is needed only for iPhones connected over USB.*pair_device works without it/);
  assert.match(setup.stderr, /Note: tesseract is not installed\. Without it OCR is unavailable/);
});

// bin/setup and the preview workflow share bin/build-idevice. A local repository and a stub cargo stand in for the
// upstream and the build, so the revision and clean-tree checks run on any host without the network.
test('bin/build-idevice builds only an unmodified checkout of the pinned idevice revision', { timeout: 20000 }, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'poki-build-idevice-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  // A small repository stands in for the pinned upstream; cargo is a stub.
  const upstream = join(dir, 'upstream');
  git('init', '-q', upstream);
  const commit = async text => { await writeFile(join(upstream, 'lib.rs'), text); git('-C', upstream, 'add', '.'); git('-C', upstream, 'commit', '-qm', 'x'); return git('-C', upstream, 'rev-parse', 'HEAD'); };
  const pinned = await commit('serial: shared\n');
  const moved = await commit('moved on\n');
  const original = await readFile(join(root, 'bin/build-idevice'), 'utf8');
  assert.match(original, /^revision=[0-9a-f]{40}$/m);
  assert.ok(original.includes('git clone https://github.com/jkcoxson/idevice.git '));
  const script = original.replace(/^revision=.*$/m, `revision=${pinned}`).replace('https://github.com/jkcoxson/idevice.git', upstream);
  const stubs = join(dir, 'stubs');
  await mkdir(stubs);
  await writeFile(join(stubs, 'cargo'), '#!/bin/sh\necho "cargo $(pwd -P) $*" >> "$LOG"\n', { mode: 0o755 });
  const project = join(dir, 'project'), idevice = join(project, '.deps/idevice'), source = join(idevice, 'lib.rs');
  await mkdir(join(project, 'bin'), { recursive: true });
  await mkdir(join(project, 'native/patches'), { recursive: true });
  await writeFile(join(project, 'bin/build-idevice'), script, { mode: 0o755 });
  const patchTo = text => writeFile(join(project, 'native/patches/idevice-host-identity.patch'), `Why.\n\ndiff --git a/lib.rs b/lib.rs\n--- a/lib.rs\n+++ b/lib.rs\n@@ -1 +1 @@\n-serial: shared\n+${text}\n`);
  const run = async (...args) => {
    const log = join(dir, 'log');
    await writeFile(log, '');
    const result = spawnSync(join(project, 'bin/build-idevice'), args, { env: { ...process.env, PATH: `${stubs}:${process.env.PATH}`, LOG: log }, encoding: 'utf8' });
    return { ...result, log: await readFile(log, 'utf8') };
  };
  const built = `cargo ${idevice} build --locked --release -p idevice-tools --bin idevice-tools --bin idevice_id -j 4\n`;

  await patchTo('serial: own');
  // A new checkout, then the patched one it left.
  for (let round = 0; round < 2; round++) {
    const result = await run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.log, built);
    assert.equal(git('-C', idevice, 'rev-parse', 'HEAD'), pinned);
    assert.equal(await readFile(source, 'utf8'), 'serial: own\n');
  }
  // A checkout from before the patch existed.
  git('-C', idevice, 'checkout', '-q', '--', '.');
  await rm(join(project, '.deps/idevice-applied.patch'));
  assert.equal((await run()).status, 0);
  assert.equal(await readFile(source, 'utf8'), 'serial: own\n');
  // A later Poki with another patch replaces the one it applied.
  await patchTo('serial: newer');
  const sourceOnly = await run('--source-only');
  assert.equal(sourceOnly.status, 0, sourceOnly.stderr);
  assert.equal(sourceOnly.log, '');
  assert.equal(await readFile(source, 'utf8'), 'serial: newer\n');

  const refused = async message => {
    const before = await readFile(source, 'utf8');
    const result = await run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.equal(result.log, '');
    assert.equal(await readFile(source, 'utf8'), before);
  };
  await writeFile(source, 'serial: edited by hand\n');
  await refused(/has local changes; it was left unchanged/);
  await writeFile(source, 'serial: newer\n');
  await writeFile(join(idevice, 'extra.rs'), '');
  await refused(/has local changes; it was left unchanged/);
  await rm(join(idevice, 'extra.rs'));
  git('-C', idevice, 'checkout', '-q', '-f', moved);
  await refused(/not the required revision; it was left unchanged/);
});
