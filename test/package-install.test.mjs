// End to end: pack this checkout as the npm package, add this platform's helpers from the local
// build in prebuilt/<platform>-<arch>/ (as the release build does), install the tarball into an empty
// project with no lifecycle scripts, then run poki doctor and an MCP handshake through poki mcp.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { access, constants, cp, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { root } from '../src/config.mjs';

const run = promisify(execFile);
const platform = `${process.platform}-${process.arch}`;
const helpers = {
  'poki-native': 'build/poki-native', ocr: 'build/ocr',
  'idevice-tools': '.deps/idevice/target/release/idevice-tools', idevice_id: '.deps/idevice/target/release/idevice_id',
  ...(process.platform === 'darwin' ? { simulator: 'build/simulator' } : {}),
};
const unbuilt = Object.values(helpers).filter(path => !existsSync(join(root, path)));
const skip = unbuilt.length ? `not built here: ${unbuilt.join(', ')} (run ./bin/setup)` : false;
const pnpm = spawnSync('pnpm', ['--version'], { encoding: 'utf8' }).status === 0;
// A shared cache keeps repeated runs fast; the installs still resolve every dependency.
const quiet = ['--no-audit', '--no-fund', '--prefer-offline'];

async function stagedTarball(dir) {
  const packed = JSON.parse((await run('npm', ['pack', '--json', '--pack-destination', dir], { cwd: root, maxBuffer: 16 << 20 })).stdout)[0];
  for (const file of packed.files) {
    assert.doesNotMatch(file.path, /^(test|native|docs|deploy|build|\.deps)\//, `${file.path} is not part of the package`);
  }
  const stage = join(dir, 'stage');
  await mkdir(stage);
  await run('tar', ['-xzf', join(dir, packed.filename), '-C', stage]);
  await rm(join(dir, packed.filename));
  const target = join(stage, 'package/prebuilt', platform);
  await mkdir(target, { recursive: true });
  for (const [name, path] of Object.entries(helpers)) await cp(join(root, path), join(target, name));
  const commit = (await run('git', ['rev-parse', '--short', 'HEAD'], { cwd: root })).stdout.trim();
  await writeFile(join(stage, 'package/prebuilt/commit'), `${commit}\n`);
  const final = JSON.parse((await run('npm', ['pack', '--json', '--pack-destination', dir], { cwd: join(stage, 'package'), maxBuffer: 16 << 20 })).stdout)[0];
  for (const name of Object.keys(helpers)) {
    const entry = final.files.find(file => file.path === `prebuilt/${platform}/${name}`);
    assert.ok(entry, `prebuilt/${platform}/${name} is packed`);
    assert.equal(entry.mode & 0o111, 0o111, `${name} stays executable`);
  }
  return { tarball: join(dir, final.filename), commit };
}

async function project(dir, name) {
  const directory = join(dir, name);
  await mkdir(directory);
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name: `poki-consumer-${name}`, private: true }));
  return directory;
}

async function verify(t, directory, commit, label) {
  const installed = join(directory, 'node_modules/poki-mcp');
  for (const name of Object.keys(helpers)) await access(join(installed, 'prebuilt', platform, name), constants.X_OK);
  assert.ok(!existsSync(join(installed, 'native')), 'no native sources in the package');
  const state = join(directory, 'state');
  const bin = join(directory, 'node_modules/.bin');
  const doctor = spawnSync(join(bin, 'poki'), ['doctor', '--json', '--state-dir', state], { encoding: 'utf8', timeout: 60000 });
  const report = JSON.parse(doctor.stdout);
  t.diagnostic(`${label}: poki doctor --json exit ${doctor.status}\n${report.checks.map(check => `${check.status} ${check.id}: ${check.detail}`).join('\n')}`);
  assert.equal(doctor.status, report.ok ? 0 : 1);
  assert.equal(report.installation, 'package');
  assert.equal(report.commit, commit);
  const checks = Object.fromEntries(report.checks.map(check => [check.id, check]));
  for (const name of Object.keys(helpers).filter(name => name !== 'idevice_id')) {
    assert.equal(checks[name].status, 'ok', `${name}: ${checks[name].detail}`);
    assert.match(checks[name].detail, /prebuilt/, name);
  }
  assert.equal(checks.sharp.status, 'ok', 'sharp loads without its install script');
  assert.deepEqual(report.daemon, { running: false });

  const listed = async (command, args) => {
    const client = new Client({ name: 'package-test', version: '1' });
    await client.connect(new StdioClientTransport({ command, args, env: { ...process.env, POKI_NO_UPDATE_CHECK: '1' }, stderr: 'pipe' }));
    try {
      assert.equal(client.getServerVersion()?.name, 'poki-mcp');
      return (await client.listTools()).tools.map(tool => tool.name);
    } finally { await client.close(); }
  };
  const tools = await listed(join(bin, 'poki'), ['mcp', '--state-dir', state]);
  for (const name of ['poki_mcp_status', 'list_devices', 'take_screenshot']) assert.ok(tools.includes(name), name);
  // npx -y <package URL> mcp runs the bin named after the package with "mcp" first.
  const all = await listed(join(bin, 'poki-mcp'), ['mcp', '--state-dir', state, '--tools', 'all']);
  assert.ok(all.length > tools.length, '--tools all lists more tools than the default');
  // Without "mcp" it is the server too, as npx -y <package URL> --state-dir DIR runs it.
  assert.deepEqual(await listed(join(bin, 'poki-mcp'), ['--state-dir', state]), tools);
  // npx -y <package URL> doctor runs the same bin, which runs doctor for that first argument.
  const viaNpx = spawnSync(join(bin, 'poki-mcp'), ['doctor', '--json', '--state-dir', state], { encoding: 'utf8', timeout: 60000 });
  assert.equal(JSON.parse(viaNpx.stdout).installation, 'package', viaNpx.stderr);
  // Listing tools never starts the service.
  assert.ok(!existsSync(join(state, 'mcp.json')), 'no service started');
}

test('the packed package installs without lifecycle scripts and runs poki doctor and poki mcp', { skip, timeout: 600000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'poki-package-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { tarball, commit } = await stagedTarball(dir);
  t.diagnostic(`${tarball}: ${(await stat(tarball)).size} bytes`);

  await t.test('npm install --ignore-scripts', async t => {
    const directory = await project(dir, 'npm');
    await run('npm', ['install', '--ignore-scripts', ...quiet, tarball], { cwd: directory, maxBuffer: 16 << 20, timeout: 300000 });
    await verify(t, directory, commit, 'npm');
  });

  await t.test('pnpm add', { skip: !pnpm && 'pnpm is not on PATH' }, async t => {
    const directory = await project(dir, 'pnpm');
    // pnpm's default: dependencies' build scripts do not run.
    await run('pnpm', ['add', '--prefer-offline', tarball], { cwd: directory, maxBuffer: 16 << 20, timeout: 300000 });
    assert.ok((await readdir(join(directory, 'node_modules'))).includes('poki-mcp'));
    await verify(t, directory, commit, 'pnpm');
  });
});
