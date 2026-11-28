// The saved-passcode flow: storage in the state directory, the screen panel's app-only tools, and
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
  assert.match(message, /screen panel/);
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
  assert.ok(!JSON.stringify(reply).includes(passcode), 'the reply never carries the passcode');
  // The helper received it in its request over the local socket: never on argv or the environment.
  const events = await f.events();
  const entered = events.find(e => e.remote === 'enter_passcode');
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

test('a refusal from the helper passes through without the passcode, and nothing was entered', async t => {
  const { f, call } = await passcodeFixture(t, { remote: { passcodeRefusal: true } });
  const passcode = 's3cret!PIN';
  await savePasscode('wireless-27', passcode, { stateDir: join(f.dir, 'state') });
  const result = await call('enter_passcode', { device: 'wireless-27' });
  assert.equal(result.isError, true);
  const message = result.content[0].text;
  assert.match(message, /Nothing was entered/);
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

test('the panel\'s passcode tools are app-only, and enter_passcode is model-visible', async t => {
  const { f } = await passcodeFixture(t);
  const { tools } = await f.a.listTools();
  const names = tools.map(tool => tool.name);
  assert.ok(names.includes('enter_passcode'));
  // Listed for the view, as every screen tool is, but their visibility names only the app:
  // a host never offers them to the model.
  for (const name of ['screen_passcode_set', 'screen_passcode_clear']) {
    const tool = tools.find(tool => tool.name === name);
    assert.deepEqual(tool?._meta?.ui?.visibility ?? tool?._meta?.['ui']?.visibility, ['app'], `${name} is app-only`);
    assert.equal(tool?.annotations?.readOnlyHint, false);
  }
  // enter_passcode itself asks no approval: saving the passcode is the authorization.
  const enter = tools.find(tool => tool.name === 'enter_passcode');
  assert.equal(enter.annotations.destructiveHint, undefined);
});

// The panel's app-only tools, in process: the device comes from the stream, never from arguments.
test('screen_passcode_set and clear save and remove the stream device\'s passcode', async t => {
  const { Coordination } = await import('../src/coordination.mjs');
  const { Session } = await import('../src/device.mjs');
  const { Screens } = await import('../src/stream/hub.mjs');
  const { runScreenTool } = await import('../src/stream/tools.mjs');
  const { fakeNative } = await import('./stream-fixture.mjs');
  const coordinator = new Coordination();
  const session = new Session(coordinator);
  const screens = new Screens({ ...fakeNative(), ffmpeg: async () => false });
  t.after(() => screens.closeAll());
  const target = { id: 'fixture-phone', kind: 'physical' };
  const resolve = async () => target;
  const passcode = 's3cret!PIN';

  const opened = await runScreenTool(session, 'screen_open', { device: 'fixture-phone', codecs: ['hevc'] }, { resolve, screens });
  assert.equal(opened.structuredContent.passcode_saved, false);
  const stream = opened.structuredContent.stream;

  const saved = await runScreenTool(session, 'screen_passcode_set', { stream, passcode }, { resolve, screens });
  assert.deepEqual(saved.structuredContent, { saved: true });
  assert.ok(!JSON.stringify(saved).includes(passcode), 'the reply never carries the passcode');
  assert.equal(await readPasscode('fixture-phone'), passcode, 'stored in the state directory');

  const again = await runScreenTool(session, 'screen_open', { device: 'fixture-phone', codecs: ['hevc'] }, { resolve, screens });
  assert.equal(again.structuredContent.passcode_saved, true);
  await runScreenTool(session, 'screen_close', { stream: again.structuredContent.stream }, { resolve, screens });

  // An invalid passcode is refused and changes nothing.
  const invalid = await runScreenTool(session, 'screen_passcode_set', { stream, passcode: '12\n4' }, { resolve, screens });
  assert.equal(invalid.isError, true);
  assert.ok(!JSON.stringify(invalid).includes('12\n4'), 'the refusal never carries the passcode');
  assert.equal(await readPasscode('fixture-phone'), passcode, 'the earlier passcode stays');

  // A removal that fails says so and keeps showing it as saved: the passcode is still usable.
  if (process.getuid?.() !== 0) {
    const passcodes = join(process.env.POKI_MCP_STATE_DIR, 'passcodes');
    await chmod(passcodes, 0o500);
    const stuck = await runScreenTool(session, 'screen_passcode_clear', { stream }, { resolve, screens }).finally(() => chmod(passcodes, 0o700));
    assert.equal(stuck.isError, true);
    assert.equal(stuck.structuredContent.reason, 'remove_failed');
    assert.equal(stuck.structuredContent.saved, true);
    assert.equal(await hasPasscode('fixture-phone'), true);
  }
  const cleared = await runScreenTool(session, 'screen_passcode_clear', { stream }, { resolve, screens });
  assert.deepEqual(cleared.structuredContent, { saved: false });
  assert.equal(await hasPasscode('fixture-phone'), false);
});
