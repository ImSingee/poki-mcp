// Running Poki from an installed npm package: its native helpers come from prebuilt/<platform>-<arch>/
// when no source build exists, poki mcp maps its flags onto the environment, and poki doctor reports
// what the host lacks without starting anything.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { root, resolveBinary } from '../src/config.mjs';
import { mcpEnvironment, UsageError } from '../src/cli.mjs';
import { fixture, value } from './fixture.mjs';

const platform = `${process.platform}-${process.arch}`;
const names = ['poki-native', 'ocr', 'simulator', 'idevice-tools', 'idevice_id'];
const builds = { 'poki-native': 'build/poki-native', ocr: 'build/ocr', simulator: 'build/simulator', 'idevice-tools': '.deps/idevice/target/release/idevice-tools', idevice_id: '.deps/idevice/target/release/idevice_id' };

test('each native helper is found through its override, then the source build, then the prebuilt copy', () => {
  const files = new Set();
  const at = (name, { base = '/poki', env = {} } = {}) => resolveBinary(name, { base, env, os: 'linux', arch: 'arm64', exists: path => files.has(path) });
  // A package: only prebuilt/<platform>-<arch>/ has them.
  for (const name of names) files.add(`/poki/prebuilt/linux-arm64/${name}`);
  for (const name of names) assert.deepEqual(at(name), { path: `/poki/prebuilt/linux-arm64/${name}`, source: 'prebuilt' }, name);
  // A source build next to them wins, so a checkout keeps running what ./bin/setup built.
  for (const name of names) files.add(`/poki/${builds[name]}`);
  for (const name of names) assert.deepEqual(at(name), { path: `/poki/${builds[name]}`, source: 'build' }, name);
  // The existing overrides win over both, and only for their own helper.
  assert.deepEqual(at('poki-native', { env: { POKI_NATIVE: '/opt/poki-native' } }), { path: '/opt/poki-native', source: 'env' });
  assert.deepEqual(at('idevice-tools', { env: { IDEVICE_TOOLS: '/opt/idevice-tools' } }), { path: '/opt/idevice-tools', source: 'env' });
  assert.equal(at('ocr', { env: { POKI_NATIVE: '/opt/poki-native', IDEVICE_TOOLS: '/opt/idevice-tools' } }).source, 'build');
  // Nothing installed: a checkout (it has native/) names its source build, a package its prebuilt copy.
  files.clear(); files.add('/checkout/native');
  assert.deepEqual(at('ocr', { base: '/checkout' }), { path: '/checkout/build/ocr', source: 'missing' });
  assert.deepEqual(at('ocr', { base: '/package' }), { path: '/package/prebuilt/linux-arm64/ocr', source: 'missing' });
});

test('poki mcp maps its flags onto the environment, the flags winning', () => {
  const env = { POKI_MCP_STATE_DIR: '/from/env', POKI_MCP_APPROVAL_MODE: 'ask', POKI_MCP_TOOLS: 'all', KEEP: '1' };
  assert.deepEqual(mcpEnvironment([], env, '/work').env, env);
  assert.deepEqual(mcpEnvironment(['--state-dir', 'state', '--approval-mode', 'host', '--tools', 'default'], env, '/work').env,
    { POKI_MCP_STATE_DIR: '/work/state', POKI_MCP_APPROVAL_MODE: 'host', POKI_MCP_TOOLS: '', KEEP: '1' });
  assert.deepEqual(mcpEnvironment(['--state-dir=/abs', '--approval-mode=allow', '--tools=all'], {}, '/work').env,
    { POKI_MCP_STATE_DIR: '/abs', POKI_MCP_APPROVAL_MODE: 'allow', POKI_MCP_TOOLS: 'all' });
  for (const args of [['--approval-mode', 'never'], ['--tools', 'some'], ['--state-dir='], ['--port', '1'], ['extra'], ['--state-dir']]) {
    assert.throws(() => mcpEnvironment(args, {}, '/work'), UsageError, args.join(' '));
  }
});

test('poki mcp refuses an unknown flag with a usage error and exit code 2', () => {
  const result = spawnSync(process.execPath, [join(root, 'bin/poki'), 'mcp', '--port', '0'], { encoding: 'utf8', input: '' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Unknown option '--port'[\s\S]*Usage: poki <command>/);
  assert.equal(result.stdout, '');
});

// The service a poki mcp starts takes the flag's approval mode, not the one in the environment.
test('poki mcp --approval-mode reaches the service it starts', { timeout: 30000 }, async t => {
  const f = await fixture(t, { daemon: false, approvalMode: 'ask' });
  await writeFile(join(f.dir, 'poki-cli.mjs'), "import { main } from './src/cli.mjs';\nawait main(process.argv.slice(2));\n");
  const client = new Client({ name: 'flag-client', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(f.dir, 'poki-cli.mjs'), 'mcp', '--approval-mode', 'host', '--tools', 'all'], env: f.env }));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  const status = value(await client.callTool({ name: 'poki_mcp_status', arguments: {} }));
  assert.equal(status.approval_mode, 'host');
  assert.equal(tools.length, status.total_tools, '--tools all lists the whole catalog');
  await f.noteAutoDaemon();
});

// A package layout: no source build and no native/, the helpers in prebuilt/. Its tools run them.
test('an installation with only prebuilt helpers runs them and reports their commit', { timeout: 30000 }, async t => {
  const f = await fixture(t, { prebuilt: true });
  assert.deepEqual(await readdir(f.dir).then(entries => entries.filter(entry => ['build', 'native'].includes(entry))), []);
  const listed = value(await f.call('list_devices'));
  assert.ok(listed.devices.some(device => device.id === 'fixture-phone'), JSON.stringify(listed));
  const status = value(await f.call('poki_mcp_status'));
  assert.equal(status.commit, 'fixture1');
  const native = (await f.events()).filter(event => event.tool === 'list-usb');
  assert.ok(native.length > 0, 'the USB inventory came from the prebuilt helper');
});

// A package installed inside another project's Git repository, with stub helpers and a PATH that
// holds only the given commands.
async function packageLayout(t, commands) {
  const dir = await mkdtemp(join(tmpdir(), 'poki-doctor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = join(dir, 'project'), installed = join(project, 'node_modules/poki-mcp'), bin = join(dir, 'path'), state = join(dir, 'state');
  await mkdir(join(installed, 'bin'), { recursive: true });
  spawnSync('git', ['init', '-q', project]);
  await cp(join(root, 'src'), join(installed, 'src'), { recursive: true });
  await cp(join(root, 'package.json'), join(installed, 'package.json'));
  await cp(join(root, 'bin/poki'), join(installed, 'bin/poki'));
  await cp(join(root, 'bin/poki-mcp'), join(installed, 'bin/poki-mcp'));
  await symlink(join(root, 'node_modules'), join(installed, 'node_modules'));
  const helpers = join(installed, 'prebuilt', platform);
  await mkdir(helpers, { recursive: true });
  await writeFile(join(installed, 'prebuilt/commit'), 'cafe123\n');
  await writeFile(join(helpers, 'poki-native'), '#!/bin/sh\ncase "$1" in\n  --version) echo "poki-native 9.9.9" ;;\n  --list-usb) echo \'{"usbmuxd":false,"devices":[]}\' ;;\n  *) exit 1 ;;\nesac\n', { mode: 0o755 });
  for (const name of ['ocr', 'idevice-tools', 'idevice_id', 'simulator']) await writeFile(join(helpers, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await mkdir(bin);
  for (const command of commands) await writeFile(join(bin, command), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const doctor = (command = 'poki') => {
    const result = spawnSync(process.execPath, [join(installed, 'bin', command), 'doctor', '--json', '--state-dir', state], { encoding: 'utf8', env: { PATH: bin, HOME: dir } });
    return { code: result.status, report: JSON.parse(result.stdout || 'null'), stderr: result.stderr };
  };
  return { installed, helpers, bin, state, doctor };
}
const required = process.platform === 'linux' ? ['ffmpeg', 'ffprobe', 'plistutil', 'zip', 'unzip'] : ['ffmpeg', 'ffprobe'];
const byId = report => Object.fromEntries(report.checks.map(check => [check.id, check]));

test('poki doctor passes with every required component and names the optional ones missing', { timeout: 30000 }, async t => {
  const layout = await packageLayout(t, required);
  const { code, report, stderr } = layout.doctor();
  t.diagnostic(JSON.stringify(report, null, 2));
  assert.equal(code, 0, stderr);
  assert.equal(report.ok, true);
  assert.equal(report.installation, 'package');
  assert.equal(report.commit, 'cafe123', 'the prebuilt commit, not the enclosing project\'s');
  const checks = byId(report);
  assert.equal(checks['poki-native'].status, 'ok');
  assert.match(checks['poki-native'].detail, /poki-native 9\.9\.9.*prebuilt/);
  for (const id of ['idevice-tools', 'ocr', ...required, 'state_dir', 'node', 'sharp']) assert.equal(checks[id].status, 'ok', id);
  assert.equal(checks.usbmuxd.status, 'optional-missing');
  assert.match(checks.usbmuxd.affects, /USB/);
  if (process.platform === 'linux') for (const id of ['tesseract', 'pymobiledevice3']) assert.equal(checks[id].status, 'optional-missing', id);
  // Poki shows no dialog on its host (approvals go through the MCP client), so nothing checks for one.
  assert.equal(checks.zenity, undefined);
  assert.ok(!report.checks.some(check => /zenity|dialog/i.test(JSON.stringify(check))), JSON.stringify(report.checks));
  if (process.platform === 'darwin') assert.equal(checks.xcode.status, 'optional-missing');
  for (const check of report.checks.filter(check => check.status !== 'ok')) assert.ok(check.hint && check.affects, check.id);
  assert.deepEqual(report.daemon, { running: false });
  await assert.rejects(readdir(layout.state), { code: 'ENOENT' }, 'doctor neither starts a service nor creates its state');
});

test('poki doctor exits 1 and says how to fix a missing required component', { timeout: 30000 }, async t => {
  const layout = await packageLayout(t, required.filter(command => command !== 'ffprobe'));
  await rm(join(layout.helpers, 'poki-native'));
  const { code, report } = layout.doctor();
  assert.equal(code, 1);
  assert.equal(report.ok, false);
  const checks = byId(report);
  assert.equal(checks.ffprobe.status, 'missing');
  assert.match(checks.ffprobe.hint, /FFmpeg/);
  assert.match(checks.ffprobe.affects, /record_screen/);
  assert.equal(checks['poki-native'].status, 'missing');
  assert.match(checks['poki-native'].detail, new RegExp(`prebuilt/${platform}/poki-native is missing`));
  assert.match(checks['poki-native'].hint, /Reinstall the poki-mcp package/);
  const text = spawnSync(process.execPath, [join(layout.installed, 'bin/poki'), 'doctor', '--state-dir', layout.state], { encoding: 'utf8', env: { PATH: layout.bin, HOME: layout.state } });
  assert.equal(text.status, 1);
  assert.match(text.stdout, /MISSING  ffprobe/);
  assert.match(text.stdout, /required components are missing/);
});

// With a service running for the state directory, doctor reports its status and device count, and
// still starts nothing.
test('poki doctor reports a running service without starting one', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import { main } from ${JSON.stringify(join(f.dir, 'src/cli.mjs'))}; await main(['doctor', '--json']);`], { encoding: 'utf8', env: f.env });
  const report = JSON.parse(result.stdout);
  assert.equal(report.daemon.running, true, result.stderr);
  assert.equal(report.daemon.pid, f.daemon.pid);
  assert.equal(report.daemon.listed_devices, 1);
  assert.equal(typeof report.daemon.status.total_tools, 'number');
  assert.equal(report.daemon.error, undefined);
});

// npx -y <package> runs the bin named after the package, poki-mcp. Its first argument picks a poki
// command when it names one, so npx -y <package> doctor checks the host; otherwise it is poki mcp.
test('poki-mcp runs doctor, update and help when named, and poki mcp otherwise', { timeout: 30000 }, async t => {
  const layout = await packageLayout(t, required);
  const viaAlias = layout.doctor('poki-mcp');
  assert.equal(viaAlias.code, 0, viaAlias.stderr);
  assert.equal(viaAlias.report.installation, 'package');
  const alias = args => spawnSync(process.execPath, [join(layout.installed, 'bin/poki-mcp'), ...args], { encoding: 'utf8', input: '', env: { PATH: layout.bin, HOME: layout.state } });
  for (const args of [['--help'], ['-h'], ['help']]) {
    const result = alias(args);
    assert.equal(result.status, 0, args.join(' '));
    assert.match(result.stdout, /^Usage: poki <command>/);
  }
  const update = alias(['update']);
  assert.equal(update.status, 0, update.stderr);
  assert.match(update.stdout, /pkg\.pr\.new\/ImSingee\/poki-mcp@master/);
  // Anything else is an argument of poki mcp: an unknown flag is its usage error.
  const flag = alias(['--port', '1']);
  assert.equal(flag.status, 2);
  assert.match(flag.stderr, /Unknown option '--port'/);
  for (const args of [['--state-dir', layout.state], ['mcp', '--state-dir', layout.state], []]) {
    const client = new Client({ name: 'alias-client', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(layout.installed, 'bin/poki-mcp'), ...args], env: { PATH: layout.bin, HOME: layout.state, POKI_MCP_STATE_DIR: layout.state, POKI_NO_UPDATE_CHECK: '1' } }));
    try {
      assert.equal(client.getServerVersion()?.name, 'poki-mcp', args.join(' '));
      assert.ok((await client.listTools()).tools.length > 0);
    } finally { await client.close(); }
  }
});
