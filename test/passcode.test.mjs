// The saved-passcode flow: storage in the state directory, the passcode view's tools, and
// enter_passcode typing it through the native helper. A passcode never appears in a reply, an
// error, or a log — the tests grep for it where it must not be.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, stat, mkdir, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

process.env.POKI_MCP_STATE_DIR = await mkdtemp(join(tmpdir(), 'poki-passcode-unit-'));

const { savePasscode, readPasscode, hasPasscode, removePasscode, validPasscode } = await import('../src/passcodes.mjs');
const { fixture } = await import('./fixture.mjs');
const { pairingNative } = await import('./support/pairing-native.mjs');

test('passcode storage: plain text, 0700 directory and 0600 file, atomic, validated', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'poki-passcodes-'));
  t.after(() => execFileSync('rm', ['-rf', stateDir]));
  await savePasscode('phone-1', '1357', { stateDir });
  assert.equal(await readPasscode('phone-1', { stateDir }), '1357');
  assert.equal((await stat(join(stateDir, 'passcodes'))).mode & 0o777, 0o700);
  assert.equal((await stat(join(stateDir, 'passcodes/phone-1'))).mode & 0o777, 0o600);
  // Nothing temporary is left next to the file, and a rewrite replaces it wholly.
  assert.deepEqual(await readdir(join(stateDir, 'passcodes')), ['phone-1']);
  await savePasscode('phone-1', 'Bear 2 honey!', { stateDir });
  assert.equal(await readPasscode('phone-1', { stateDir }), 'Bear 2 honey!');
  assert.deepEqual(await readdir(join(stateDir, 'passcodes')), ['phone-1']);
  // Invalid passcodes are rejected and never stored.
  for (const bad of ['123', 'x'.repeat(129), '12\n34', '密码1234', 'ab cd'.slice(0, 3)]) {
    await assert.rejects(savePasscode('phone-2', bad, { stateDir }), /4 to 128 printable ASCII/);
  }
  assert.equal(await hasPasscode('phone-2', { stateDir }), false);
  assert.equal(validPasscode('1234'), true);
  assert.equal(validPasscode(' '.repeat(4)), true);
  // Removal deletes the file; reading a removed or unknown device finds nothing.
  await removePasscode('phone-1', { stateDir });
  assert.equal(await hasPasscode('phone-1', { stateDir }), false);
  assert.equal(await readPasscode('phone-1', { stateDir }), undefined);
});

test('overlapping saves for one iPhone leave exactly one of the passcodes, never a mix', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'poki-passcodes-'));
  t.after(() => execFileSync('rm', ['-rf', stateDir]));
  for (let round = 0; round < 20; round++) {
    const long = '12345678901234567890', short = '4321';
    await Promise.all([savePasscode('phone-1', long, { stateDir }), savePasscode('phone-1', short, { stateDir }), removePasscode('phone-1', { stateDir }), savePasscode('phone-1', short, { stateDir })]);
    // Applied in the order asked: the last save wins whole.
    assert.equal(await readPasscode('phone-1', { stateDir }), short);
    assert.deepEqual(await readdir(join(stateDir, 'passcodes')), ['phone-1'], 'no temporary file is left behind');
  }
});

test('a passcode that cannot be deleted is reported, not confirmed as removed', { skip: process.getuid?.() === 0 && 'root ignores directory permissions' }, async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'poki-passcodes-'));
  t.after(async () => { await chmod(join(stateDir, 'passcodes'), 0o700).catch(() => {}); execFileSync('rm', ['-rf', stateDir]); });
  await savePasscode('phone-1', '1357', { stateDir });
  await chmod(join(stateDir, 'passcodes'), 0o500);
  await assert.rejects(removePasscode('phone-1', { stateDir }), /could not be removed/);
  assert.equal(await hasPasscode('phone-1', { stateDir }), true);
  // Removing one that is not there is not a failure.
  await chmod(join(stateDir, 'passcodes'), 0o700);
  await removePasscode('phone-2', { stateDir });
});

// A daemon fixture with one wirelessly paired iPhone, as in pairing.test.mjs.
async function passcodeFixture(t, { remote = {}, env = {} } = {}) {
  const f = await fixture(t, {
    approvalMode: 'allow',
    beforeStart: async dir => {
      await writeFile(join(dir, 'build/poki-native'), pairingNative, { mode: 0o755 });
      await writeFile(join(dir, 'pairing.json'), JSON.stringify({ pairHost: [], remote, names: { 'wireless-27': 'Wireless iPhone' } }));
      const directory = join(dir, 'state/remote/wireless-27');
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'config.json'), JSON.stringify({ id: 'wireless-27', host: '192.0.2.50', port: 49152, pairing_file: join(directory, 'pairing.plist') }));
      await writeFile(join(dir, 'state/remote-devices.json'), JSON.stringify([{ id: 'wireless-27', name: 'Wireless iPhone', config_path: join(directory, 'config.json') }]));
    },
    extraEnv: () => env,
  });
  t.after(() => { try { execFileSync('pkill', ['-f', `${f.dir}/build/poki-native`]); } catch {} });
  const data = result => {
    assert.ok(!result.isError, JSON.stringify(result));
    return result.structuredContent ?? JSON.parse(result.content.find(c => c.type === 'text').text);
  };
  const call = (name, args = {}, client = f.a) => client.callTool({ name, arguments: args });
  return { f, data, call };
}

test('enter_passcode without a saved passcode sends nothing and says how to save one', async t => {
  const { f, data, call } = await passcodeFixture(t);
  // The helper is already running for this phone, so any request the call made would be logged.
  data(await call('list_devices'));
  const before = (await f.events()).filter(e => e.remote).length;
  const result = await call('enter_passcode', { device: 'wireless-27' });
  assert.equal(result.isError, true);
  const message = result.content[0].text;
  assert.match(message, /No passcode is saved/);
  assert.match(message, /save_passcode/);
  const ops = (await f.events()).filter(e => e.remote).map(e => e.remote);
  assert.deepEqual(ops.slice(before), [], 'nothing reached the phone, not even the read before input');
});

test('enter_passcode sends the saved passcode to the helper, and no reply or log shows it', async t => {
  const callLog = join(await mkdtemp(join(tmpdir(), 'poki-calllog-')), 'calls.log');
  const { f, data, call } = await passcodeFixture(t, { env: { POKI_MCP_CALL_LOG: callLog } });
  const passcode = 's3cret!PIN';
  await savePasscode('wireless-27', passcode, { stateDir: join(f.dir, 'state') });
  // list_devices reports it, so the agent knows enter_passcode can work.
  const listed = data(await call('list_devices'));
  const device = listed.devices.find(d => d.id === 'wireless-27');
  assert.equal(device.passcode_saved, true);
  const reply = data(await call('enter_passcode', { device: 'wireless-27' }));
  assert.equal(reply.sent, true);
  // This helper predates the lock-state probe. A sent input still has an explicit unknown result.
  assert.equal(reply.unlock_status, 'unknown');
  assert.match(reply.instruction, /do not automatically retry/i);
  assert.ok(!JSON.stringify(reply).includes(passcode), 'the reply never carries the passcode');
  // The helper received it in its request over the local socket: never on argv or the environment.
  const events = await f.events();
  const attempts = events.filter(e => e.remote === 'enter_passcode');
  assert.equal(attempts.length, 1);
  const [entered] = attempts;
  assert.equal(entered.request.passcode, passcode);
  assert.ok(!entered.args?.some(arg => arg.includes(passcode)), 'never on the helper\'s command line');
  // Not in the call log either.
  const log = await readFile(callLog, 'utf8').catch(() => '');
  assert.ok(!log.includes(passcode), 'the call log never carries the passcode');
  assert.match(log, /enter_passcode/);
  // Not in the daemon's own log.
  const daemonLog = await readFile(join(f.dir, 'state/daemon.log'), 'utf8').catch(() => '');
  assert.ok(!daemonLog.includes(passcode), 'daemon.log never carries the passcode');
});

test('unlock status and foreground app text reach the caller independently, with one input per call', async t => {
  const f = await fixture(t);
  await savePasscode('fixture-phone', 'test-only', { stateDir: join(f.dir, 'state') });
  for (const verified of [true, false]) {
    await f.set({
      bundleId: 'com.example.notes', label: 'Recording details',
      inputReply: { sent: true, return_pressed: true, unlock_verified: verified, unlock_status: verified ? 'unlocked' : 'unknown' },
    });
    const result = await f.call('enter_passcode');
    assert.ok(!result.isError, JSON.stringify(result));
    const reply = JSON.parse(result.content[0].text);
    assert.equal(reply.sent, true);
    assert.equal(reply.return_pressed, true);
    assert.equal(reply.unlock_status, verified ? 'unlocked' : 'unknown');
    assert.equal(reply.screen.foreground, 'com.example.notes');
    assert.match(reply.screen.text.join(' '), /Recording details/);
  }
  assert.equal((await f.events()).filter(e => e.op === 'enter_passcode').length, 2);
});

test('screen readback failure preserves the unlock receipt and uncertain delivery never repeats input', async t => {
  const f = await fixture(t);
  await savePasscode('fixture-phone', 'test-only', { stateDir: join(f.dir, 'state') });
  await f.set({ axUnavailable: true, ocrUnavailable: true, inputReply: { sent: true, unlock_status: 'unlocked', unlock_verified: true } });
  const confirmed = await f.call('enter_passcode');
  assert.ok(!confirmed.isError, JSON.stringify(confirmed));
  const receipt = JSON.parse(confirmed.content[0].text);
  assert.equal(receipt.sent, true);
  assert.equal(receipt.unlock_status, 'unlocked');
  assert.match(receipt.screen.unavailable, /Text recognition unavailable/);
  assert.equal((await f.events()).filter(e => e.op === 'enter_passcode').length, 1);

  await f.set({ inputError: true });
  const uncertain = await f.call('enter_passcode');
  assert.equal(uncertain.isError, true);
  const error = JSON.parse(uncertain.content[0].text);
  assert.equal(error.unlock_status, 'unknown');
  assert.match(error.instruction, /Do not automatically retry/);
  assert.equal((await f.events()).filter(e => e.op === 'enter_passcode').length, 2);
});

test('a refusal from the helper passes through without the passcode, and nothing was entered', async t => {
  const { f, call } = await passcodeFixture(t, { remote: { passcodeRefusal: true } });
  const passcode = 's3cret!PIN';
  await savePasscode('wireless-27', passcode, { stateDir: join(f.dir, 'state') });
  const result = await call('enter_passcode', { device: 'wireless-27' });
  assert.equal(result.isError, true);
  const message = result.content[0].text;
  assert.match(message, /Nothing was entered/);
  // The helper's instruction reaches the agent unchanged: bring up the entry, never "keep it unlocked".
  assert.match(message, /Bring up the lock screen's passcode entry and call enter_passcode again/);
  assert.doesNotMatch(message, /unlocked/);
  assert.ok(!message.includes(passcode), 'the refusal never carries the passcode');
});

test('enter_passcode is refused while another session holds the device, like other input', async t => {
  const { f, data, call } = await passcodeFixture(t);
  const passcode = '4242';
  await savePasscode('wireless-27', passcode, { stateDir: join(f.dir, 'state') });
  const other = await f.connect();
  const lease = data(await other.callTool({ name: 'acquire_device', arguments: { device: 'wireless-27' } }));
  assert.equal(lease.state, 'active');
  const result = await call('enter_passcode', { device: 'wireless-27' });
  assert.equal(result.isError, true);
  const ops = (await f.events()).filter(e => e.remote === 'enter_passcode');
  assert.deepEqual(ops, [], 'nothing reached the native helper');
});

test('unpair_device deletes the saved passcode', async t => {
  const { f, data, call } = await passcodeFixture(t);
  await savePasscode('wireless-27', '4242', { stateDir: join(f.dir, 'state') });
  assert.equal(await hasPasscode('wireless-27', { stateDir: join(f.dir, 'state') }), true);
  const result = data(await call('unpair_device', { device: 'wireless-27' }));
  assert.equal(result.unpaired, true);
  assert.ok(result.removed.includes('saved passcode'));
  assert.equal(await hasPasscode('wireless-27', { stateDir: join(f.dir, 'state') }), false);
});

test('save_passcode opens the passcode view for the model; passcode_set and passcode_clear are the view\'s alone', async t => {
  const { f } = await passcodeFixture(t);
  const { tools } = await f.a.listTools();
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
  assert.ok(byName.enter_passcode);
  // Inline in the conversation, like the pairing view.
  assert.deepEqual(byName.save_passcode._meta.ui, { resourceUri: 'ui://poki/passcode', visibility: ['model', 'app'] });
  assert.equal(byName.save_passcode._meta['ui/resourceUri'], 'ui://poki/passcode');
  assert.deepEqual(byName.save_passcode._meta['lobehub/ui'], { preferredModelDisplayMode: 'inline' });
  assert.equal(byName.save_passcode.annotations.readOnlyHint, true);
  assert.match(byName.save_passcode.description, /you never receive it/);
  // Listed for the view, but their visibility names only the app: a host never offers them to the model.
  for (const name of ['passcode_set', 'passcode_clear']) {
    assert.deepEqual(byName[name]?._meta?.ui?.visibility, ['app'], `${name} is app-only`);
    assert.equal(byName[name].annotations.readOnlyHint, false);
    assert.deepEqual(Object.keys(byName[name].inputSchema.properties).sort(), name === 'passcode_set' ? ['device', 'passcode'] : ['device'], 'keyed by device, not by a stream');
  }
  // The screen panel no longer saves passcodes.
  for (const name of ['screen_passcode_set', 'screen_passcode_clear']) assert.equal(byName[name], undefined, `${name} is gone`);
  // enter_passcode itself asks no approval: saving the passcode is the authorization.
  assert.equal(byName.enter_passcode.annotations.destructiveHint, undefined);
});

test('save_passcode tells the agent the person types the passcode in the view, and where else it can be saved', async t => {
  const { data, call } = await passcodeFixture(t);
  const opened = await call('save_passcode', { device: 'wireless-27' });
  assert.deepEqual(data(opened), { device: 'wireless-27', passcode_saved: false, view: 'ui://poki/passcode' });
  const text = opened.content[0].text;
  assert.match(text, /types the passcode in the view/);
  assert.match(text, /you never receive it/);
  // A client without MCP Apps shows no view: the text says where the passcode can be saved instead.
  assert.match(text, /Without MCP Apps no view appears: the passcode can be saved only in a client with MCP Apps, or by the person on the Poki computer with `poki passcode set --device wireless-27`/);
  const any = await call('save_passcode', {});
  assert.deepEqual(data(any), { view: 'ui://poki/passcode' });
  assert.match(any.content[0].text, /they choose the iPhone there/);
  assert.match(any.content[0].text, /`poki passcode set`/);
  // A device that is not connected is refused.
  const unknown = await call('save_passcode', { device: 'nowhere' });
  assert.equal(unknown.isError, true);
});

test('passcode_set and passcode_clear through the service: validated, keyed by device, never echoed or logged', async t => {
  const callLog = join(await mkdtemp(join(tmpdir(), 'poki-calllog-')), 'calls.log');
  const { f, data, call } = await passcodeFixture(t, { env: { POKI_MCP_CALL_LOG: callLog } });
  const stateDir = join(f.dir, 'state');
  const passcode = 'v13w!Secret';
  const saved = await call('passcode_set', { device: 'wireless-27', passcode });
  assert.deepEqual(data(saved), { saved: true });
  assert.ok(!JSON.stringify(saved).includes(passcode), 'the reply never carries the passcode');
  assert.equal(await readPasscode('wireless-27', { stateDir }), passcode);
  assert.equal((await stat(join(stateDir, 'passcodes/wireless-27'))).mode & 0o777, 0o600);
  assert.equal(data(await call('list_devices')).devices.find(d => d.id === 'wireless-27').passcode_saved, true);
  assert.equal(data(await call('save_passcode', { device: 'wireless-27' })).passcode_saved, true);
  // An invalid passcode is refused, changes nothing, and is not repeated back.
  const invalid = await call('passcode_set', { device: 'wireless-27', passcode: 'ab\tcd' });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.structuredContent.reason, 'invalid_passcode');
  assert.ok(!JSON.stringify(invalid).includes('ab\tcd'));
  assert.equal(await readPasscode('wireless-27', { stateDir }), passcode, 'the earlier passcode stays');
  // A device that is not connected is refused without saving anything.
  const unknown = await call('passcode_set', { device: 'nowhere', passcode: '2468' });
  assert.equal(unknown.isError, true);
  assert.ok(!JSON.stringify(unknown).includes('2468'));
  assert.equal(await hasPasscode('nowhere', { stateDir }), false);
  // Neither tool runs inside a batch.
  const batched = await call('batch_commands', { device: 'wireless-27', commands: [{ tool: 'passcode_clear', arguments: {} }] });
  assert.match(JSON.stringify(batched), /The passcode tools are for the passcode view/);
  assert.equal(await hasPasscode('wireless-27', { stateDir }), true);
  assert.deepEqual(data(await call('passcode_clear', { device: 'wireless-27' })), { saved: false });
  assert.equal(await hasPasscode('wireless-27', { stateDir }), false);
  assert.equal(data(await call('list_devices')).devices.find(d => d.id === 'wireless-27').passcode_saved, false);
  // Neither the call log nor the daemon's log carries it.
  const log = await readFile(callLog, 'utf8').catch(() => '');
  assert.match(log, /passcode_set/);
  assert.ok(!log.includes(passcode), 'the call log never carries the passcode');
  const daemonLog = await readFile(join(stateDir, 'daemon.log'), 'utf8').catch(() => '');
  assert.ok(!daemonLog.includes(passcode), 'daemon.log never carries the passcode');
});

// The view's app-only tools, in process: a removal that fails is reported, never confirmed.
test('passcode_clear reports a removal that failed, and the passcode stays usable', { skip: process.getuid?.() === 0 && 'root ignores directory permissions' }, async () => {
  const { runPasscodeTool } = await import('../src/passcode-tools.mjs');
  const target = { id: 'fixture-phone', kind: 'physical' };
  const resolve = async () => target;
  const passcode = 's3cret!PIN';
  assert.deepEqual((await runPasscodeTool('passcode_set', { device: 'fixture-phone', passcode }, { resolve })).structuredContent, { saved: true });
  assert.equal(await readPasscode('fixture-phone'), passcode, 'stored in the state directory');
  const passcodes = join(process.env.POKI_MCP_STATE_DIR, 'passcodes');
  await chmod(passcodes, 0o500);
  const stuck = await runPasscodeTool('passcode_clear', { device: 'fixture-phone' }, { resolve }).finally(() => chmod(passcodes, 0o700));
  assert.equal(stuck.isError, true);
  assert.equal(stuck.structuredContent.reason, 'remove_failed');
  assert.equal(stuck.structuredContent.saved, true);
  assert.equal(await hasPasscode('fixture-phone'), true);
  assert.deepEqual((await runPasscodeTool('passcode_clear', { device: 'fixture-phone' }, { resolve })).structuredContent, { saved: false });
  assert.equal(await hasPasscode('fixture-phone'), false);
  // Only an iPhone: a simulator or a WebDriverAgent phone has no passcode Poki can type.
  for (const other of [{ id: 'sim-1', kind: 'simulator', name: 'iPhone 17' }, { id: 'wda:http://x', kind: 'physical', wda: true }]) {
    const refused = await runPasscodeTool('passcode_set', { device: other.id, passcode: '1234' }, { resolve: async () => other });
    assert.equal(refused.isError, true);
    assert.equal(refused.structuredContent.reason, 'unknown_device');
  }
});

test('screen_open no longer reports passcode_saved: the screen panel has no passcode control', async t => {
  const { Coordination } = await import('../src/coordination.mjs');
  const { Session } = await import('../src/device.mjs');
  const { Screens } = await import('../src/stream/hub.mjs');
  const { runScreenTool } = await import('../src/stream/tools.mjs');
  const { fakeNative } = await import('./stream-fixture.mjs');
  const session = new Session(new Coordination());
  const screens = new Screens({ ...fakeNative(), ffmpeg: async () => false });
  t.after(() => screens.closeAll());
  const resolve = async () => ({ id: 'fixture-phone', kind: 'physical' });
  const opened = await runScreenTool(session, 'screen_open', { device: 'fixture-phone', codecs: ['hevc'] }, { resolve, screens });
  assert.equal('passcode_saved' in opened.structuredContent, false);
  await assert.rejects(runScreenTool(session, 'screen_passcode_set', { stream: opened.structuredContent.stream, passcode: '1234' }, { resolve, screens }), /Unknown screen tool/);
  await runScreenTool(session, 'screen_close', { stream: opened.structuredContent.stream }, { resolve, screens });
  // Nor its page: no passcode bar, input or tool call.
  const html = await readFile(new URL('../src/views/screen.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /passcode/i);
});

// poki passcode on the Poki computer, for a client without MCP Apps.
const { passcodeCommand } = await import('../src/passcode-cli.mjs');
const { EventEmitter } = await import('node:events');
const { spawnSync } = await import('node:child_process');

// A terminal stand-in: each prompt written to stderr is answered with the next line, as typed keys.
function fakeTerminal(lines) {
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, isRaw: false, modes: [], setRawMode(on) { this.isRaw = on; this.modes.push(on); }, resume() {}, pause() {} });
  let shown = '';
  const stderr = { write(text) { shown += text; if (/: $/.test(text) && lines.length) { const keys = lines.shift(); setImmediate(() => { assert.equal(stdin.isRaw, true, 'echo is off while the passcode is typed'); stdin.emit('data', Buffer.from(keys)); }); } } };
  let out = '';
  const stdout = { write(text) { out += text; } };
  return { io: { stdin, stderr, stdout, env: {} }, stdin, shown: () => shown, out: () => out };
}

async function cliState(t, paired = true) {
  const stateDir = await mkdtemp(join(tmpdir(), 'poki-passcode-cli-'));
  t.after(() => execFileSync('rm', ['-rf', stateDir]));
  if (paired) await writeFile(join(stateDir, 'remote-devices.json'), JSON.stringify([{ id: 'lab-iphone', name: 'Lab iPhone', config_path: join(stateDir, 'remote/lab-iphone/config.json') }]));
  return stateDir;
}

test('poki passcode set reads the passcode twice with hidden input from a terminal and never shows it', async t => {
  const stateDir = await cliState(t);
  // A typo deleted with Backspace; without --device the one iPhone paired over Wi-Fi is taken.
  const term = fakeTerminal(['4x\x7f826\r', '4826\r']);
  assert.equal(await passcodeCommand(['set', '--state-dir', stateDir], term.io), 0);
  assert.equal(await readPasscode('lab-iphone', { stateDir }), '4826');
  assert.equal((await stat(join(stateDir, 'passcodes'))).mode & 0o777, 0o700);
  assert.equal((await stat(join(stateDir, 'passcodes/lab-iphone'))).mode & 0o777, 0o600);
  assert.match(term.shown(), /Passcode for Lab iPhone \(lab-iphone\): /);
  assert.ok(!term.shown().includes('4826') && !term.out().includes('4826'), 'nothing echoes the passcode');
  assert.deepEqual(term.stdin.modes, [true, false, true, false], 'raw mode on for each entry, restored after');
  assert.match(term.out(), /Passcode saved for Lab iPhone/);

  // Two entries that differ save nothing; neither does Ctrl-C.
  const differ = fakeTerminal(['1111\r', '1112\r']);
  assert.equal(await passcodeCommand(['set', '--device', 'lab-iphone', '--state-dir', stateDir], differ.io), 1);
  assert.match(differ.shown(), /differ\. Nothing was saved/);
  const cancelled = fakeTerminal(['99\x03']);
  assert.equal(await passcodeCommand(['set', '--device', 'lab-iphone', '--state-dir', stateDir], cancelled.io), 1);
  assert.equal(await readPasscode('lab-iphone', { stateDir }), '4826', 'the saved passcode is unchanged');
  // An invalid one is refused before it is asked again.
  const short = fakeTerminal(['12\r']);
  assert.equal(await passcodeCommand(['set', '--device', 'lab-iphone', '--state-dir', stateDir], short.io), 1);
  assert.match(short.shown(), /4 to 128 printable ASCII/);

  // status says which iPhone has one, never what it is; clear removes it.
  const status = fakeTerminal([]);
  assert.equal(await passcodeCommand(['status', '--state-dir', stateDir], status.io), 0);
  assert.equal(status.out(), 'Lab iPhone (lab-iphone): passcode saved\n');
  const clear = fakeTerminal([]);
  assert.equal(await passcodeCommand(['clear', '--device', 'lab-iphone', '--state-dir', stateDir], clear.io), 0);
  assert.equal(await hasPasscode('lab-iphone', { stateDir }), false);
  await assert.rejects(passcodeCommand(['clear', '--state-dir', stateDir], fakeTerminal([]).io), /--device/);
  await assert.rejects(passcodeCommand(['set', '--device', '../x', '--state-dir', stateDir], fakeTerminal([]).io), /Invalid device id/);
});

test('poki passcode set refuses a stdin that is no terminal unless --stdin is given', async t => {
  const stateDir = await cliState(t, false);
  const poki = (args, input) => spawnSync(process.execPath, [join(import.meta.dirname, '../bin/poki'), 'passcode', ...args, '--state-dir', stateDir], { encoding: 'utf8', input });
  const piped = poki(['set', '--device', 'usb-iphone'], '2468\n');
  assert.equal(piped.status, 2);
  assert.match(piped.stderr, /reads the passcode from a terminal.*--stdin/s);
  assert.equal(await hasPasscode('usb-iphone', { stateDir }), false);
  // Without --device and no iPhone paired over Wi-Fi, it asks for the id.
  assert.equal(poki(['set', '--stdin'], '2468\n').status, 2);
  const passcode = 'Bear 2 honey!';
  const saved = poki(['set', '--device', 'usb-iphone', '--stdin'], `${passcode}\n`);
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(await readPasscode('usb-iphone', { stateDir }), passcode, 'the trailing newline is not part of it');
  assert.ok(!saved.stdout.includes(passcode) && !saved.stderr.includes(passcode));
  // A device with a saved passcode is listed even when it is not paired over Wi-Fi (a USB iPhone).
  const status = poki(['status']);
  assert.equal(status.stdout, 'usb-iphone: passcode saved\n');
  assert.ok(!status.stdout.includes(passcode));
  assert.equal(poki(['set', '--device', 'usb-iphone', '--stdin'], 'no\n').status, 1);
  assert.equal(poki(['clear', '--device', 'usb-iphone']).status, 0);
  assert.equal(await hasPasscode('usb-iphone', { stateDir }), false);
  // poki-mcp takes the command too, and --help lists it.
  assert.match(spawnSync(process.execPath, [join(import.meta.dirname, '../bin/poki-mcp'), 'passcode', 'status', '--state-dir', stateDir], { encoding: 'utf8' }).stdout, /No iPhone is paired/);
  assert.match(spawnSync(process.execPath, [join(import.meta.dirname, '../bin/poki'), '--help'], { encoding: 'utf8' }).stdout, /passcode  Save, remove or check/);
});
