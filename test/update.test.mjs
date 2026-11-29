import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdir, readFile, readdir, writeFile, symlink, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { root } from '../src/config.mjs';
import { fixture, value } from './fixture.mjs';

const exec = promisify(execFile);
const release = { tag_name: 'v0.2.0', body: 'Updates are now available. More details follow.', html_url: 'https://github.com/ImSingee/poki-mcp/releases/tag/v0.2.0', draft: false, prerelease: false };
// GitHub's Latest can be an app release; Poki MCP's own releases are the vX.Y.Z tags.
const api = 'https://api.github.com/repos/ImSingee/poki-mcp';
const github = {
  [`${api}/releases/latest`]: { tag_name: 'app-0.4.0-beta.1', body: 'Poki app Beta.', draft: false, prerelease: false },
  [`${api}/git/matching-refs/tags/v`]: ['v0.1.0', 'v0.2.0', 'v0.2.1-rc.1'].map(tag => ({ ref: `refs/tags/${tag}` })),
  [`${api}/releases/tags/v0.2.0`]: release,
};
async function cli(dir, args, env = {}) {
  try { return { code: 0, ...await exec(join(dir, 'bin/poki'), args, { cwd: dir, env: { ...process.env, POKI_MCP_STATE_DIR: join(dir, 'state'), ...env } }) }; }
  catch (error) { return { code: error.code, stdout: error.stdout, stderr: error.stderr }; }
}
const copyCLI = dir => cp(join(root, 'bin'), join(dir, 'bin'), { recursive: true });

test('poki_mcp_status exposes releases, honors opt-out and stays quiet offline', async t => {
  for (const scenario of ['older', 'equal', 'newer', 'disabled', 'offline', 'cached', 'default']) await t.test(scenario, async t => {
    const f = await fixture(t, { beforeStart: async dir => {
      const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
      pkg.version = scenario === 'equal' ? '0.2.0' : scenario === 'newer' ? '0.3.0' : '0.1.0';
      await writeFile(join(dir, 'package.json'), JSON.stringify(pkg));
      await mkdir(join(dir, 'state'));
      if (scenario === 'cached') await writeFile(join(dir, 'state/update-check.json'), JSON.stringify({ checkedAt: Date.now(), release }));
      const daemon = join(dir, 'src/daemon.mjs');
      await writeFile(daemon, `${scenario === 'default' ? '' : `process.env.POKI_NO_UPDATE_CHECK = '${scenario === 'disabled' ? '1' : ''}';\n`}const originalFetch = globalThis.fetch;\nglobalThis.fetch = async (url, options) => {\n const answers = ${JSON.stringify(github)};\n if (!(String(url) in answers)) return originalFetch(url, options);\n await (await import('node:fs/promises')).appendFile(${JSON.stringify(join(dir, 'release-requests'))}, 'request\\n');\n if (options.headers.Authorization || options.headers.authorization) throw Error('Release request must be anonymous');\n ${['offline', 'cached', 'disabled'].includes(scenario) ? "throw Error('Synthetic offline network');" : 'return new Response(JSON.stringify(answers[String(url)]), { status: 200 });'}\n};\n` + await readFile(daemon, 'utf8'));
    } });
    const result = value(await f.call('poki_mcp_status'));
    const visible = ['older', 'cached'].includes(scenario);
    if (visible) assert.deepEqual(result.update, { version: '0.2.0', summary: 'Updates are now available.', url: release.html_url, command: 'poki update' });
    else assert.equal(result.update, undefined);
    if (['cached', 'disabled', 'default'].includes(scenario)) await assert.rejects(readFile(join(f.dir, 'release-requests')), { code: 'ENOENT' });
    if (scenario === 'offline') assert.equal(JSON.parse(await readFile(join(f.dir, 'state/update-check.json'), 'utf8')).release, null);
    t.diagnostic(`$ node bin/call.mjs poki_mcp_status (${scenario}, synthetic release/device)\n${JSON.stringify(result)}`);
  });
});

// bin/poki runs mcp, doctor and update. No arguments or help print the usage; any other command
// is a usage error (exit 2), and no standalone agent starts.
test('poki prints its usage, refuses unknown commands and keeps the update usage', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'poki-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await copyCLI(dir);
  await cp(join(root, 'src'), join(dir, 'src'), { recursive: true });
  for (const args of [[], ['--help'], ['help']]) {
    const result = await cli(dir, args);
    assert.equal(result.code, 0, `poki ${args.join(' ')}`);
    assert.match(result.stdout, /^Usage: poki <command>[\s\S]*\bmcp\b[\s\S]*--state-dir[\s\S]*--approval-mode[\s\S]*--tools[\s\S]*\bdoctor\b[\s\S]*--json[\s\S]*\bupdate\b/);
  }
  for (const args of [['status'], ['login'], ['telegram'], ['open Settings']]) {
    const result = await cli(dir, args);
    assert.equal(result.code, 2, `poki ${args.join(' ')}`);
    assert.match(result.stderr, /Unknown command[\s\S]*Usage: poki <command>/);
    assert.equal(result.stdout, '');
  }
  const usage = await cli(dir, ['update', '--help']);
  assert.equal(usage.code, 0, usage.stderr); assert.match(usage.stdout, /^Usage: poki update/);
  const extra = await cli(dir, ['update', 'now']);
  assert.equal(extra.code, 1); assert.match(extra.stdout, /^Usage: poki update/);
});

// The default branch is whatever origin names: upstream Poki uses main, this fork master.
for (const defaultBranch of ['main', 'master']) test(`poki update fast-forwards a clean ${defaultBranch} checkout and preserves dirty or other-branch checkouts`, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'poki-update-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const upstream = join(dir, 'upstream'), installed = join(dir, 'installed');
  await mkdir(upstream);
  await cp(join(root, 'src'), join(upstream, 'src'), { recursive: true });
  await cp(join(root, 'package.json'), join(upstream, 'package.json'));
  await copyCLI(upstream);
  await writeFile(join(upstream, '.gitignore'), 'node_modules\nbuild/\n.env\n');
  await writeFile(join(upstream, 'bin/setup'), '#!/bin/sh\nset -eu\nmkdir -p build\nnode -p "JSON.parse(require(\'fs\').readFileSync(\'package.json\')).version" > build/version\n', { mode: 0o755 });
  const git = (cwd, ...args) => exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd });
  await git(upstream, 'init', '-b', defaultBranch);
  await git(upstream, 'add', '.'); await git(upstream, 'commit', '-m', 'fixture baseline');
  await git(dir, 'clone', upstream, installed);
  await symlink(join(root, 'node_modules'), join(installed, 'node_modules'));
  const pkg = JSON.parse(await readFile(join(upstream, 'package.json'), 'utf8')); pkg.version = '0.2.0';
  await writeFile(join(upstream, 'package.json'), JSON.stringify(pkg));
  await git(upstream, 'commit', '-am', 'fixture release');
  const before = (await git(installed, 'rev-parse', 'HEAD')).stdout;
  await writeFile(join(installed, 'local-note'), 'keep this');
  const dirty = await cli(installed, ['update']);
  assert.notEqual(dirty.code, 0); assert.match(dirty.stderr, /local changes/i);
  assert.equal((await git(installed, 'rev-parse', 'HEAD')).stdout, before);
  assert.equal(await readFile(join(installed, 'local-note'), 'utf8'), 'keep this');
  await rm(join(installed, 'local-note'));
  const original = await readFile(join(installed, 'package.json'), 'utf8');
  await writeFile(join(installed, 'package.json'), original + '\n');
  const tracked = await cli(installed, ['update']);
  assert.notEqual(tracked.code, 0); assert.match(tracked.stderr, /local changes/i);
  assert.equal(await readFile(join(installed, 'package.json'), 'utf8'), original + '\n');
  await writeFile(join(installed, 'package.json'), original);
  await git(installed, 'switch', '-c', 'feature');
  const branch = await cli(installed, ['update']);
  assert.notEqual(branch.code, 0); assert.match(branch.stderr, new RegExp(`not on ${defaultBranch}`));
  await git(installed, 'switch', defaultBranch);
  const updated = await cli(installed, ['update']);
  assert.equal(updated.code, 0, updated.stderr); assert.match(updated.stdout, /npm start/);
  assert.equal((await git(installed, 'rev-parse', 'HEAD')).stdout, (await git(upstream, 'rev-parse', 'HEAD')).stdout);
  assert.equal((await readFile(join(installed, 'build/version'), 'utf8')).trim(), '0.2.0');
  t.diagnostic(`Synthetic local release remote and setup script. Real Git update and CLI.\n$ poki update (dirty)\n${dirty.stderr}\n$ poki update (feature branch)\n${branch.stderr}\n$ poki update (clean main)\n${updated.stdout}`);
  await t.test('preserves ignored files when upstream starts tracking them', async () => {
    await writeFile(join(installed, '.env'), 'local fixture data\n');
    await writeFile(join(upstream, '.env'), 'upstream fixture data\n');
    await git(upstream, 'add', '-f', '.env');
    await git(upstream, 'commit', '-m', 'fixture tracked environment');
    const head = (await git(installed, 'rev-parse', 'HEAD')).stdout;
    assert.equal((await git(installed, 'status', '--porcelain', '--untracked-files=all')).stdout, '');
    await rm(join(installed, 'build/version'));
    const conflict = await cli(installed, ['update']);
    const contents = await readFile(join(installed, '.env'), 'utf8');
    t.diagnostic(`$ poki update (ignored .env collision)\n${conflict.stdout}${conflict.stderr}exit=${conflict.code}\n.env=${contents}`);
    assert.equal(contents, 'local fixture data\n');
    assert.notEqual(conflict.code, 0);
    assert.match(conflict.stderr, /\.env/);
    assert.equal((await git(installed, 'rev-parse', 'HEAD')).stdout, head);
    await assert.rejects(readFile(join(installed, 'build/version')), { code: 'ENOENT' });
    await rm(join(installed, '.env'));
    const retry = await cli(installed, ['update']);
    assert.equal(retry.code, 0, retry.stderr);
    assert.equal((await git(installed, 'rev-parse', 'HEAD')).stdout, (await git(upstream, 'rev-parse', 'HEAD')).stdout);
    assert.equal(await readFile(join(installed, '.env'), 'utf8'), 'upstream fixture data\n');
    assert.equal((await readFile(join(installed, 'build/version'), 'utf8')).trim(), '0.2.0');
    t.diagnostic(`$ poki update (collision removed by fixture owner)\n${retry.stdout}${retry.stderr}`);
  });
  const project = join(dir, 'project'), packaged = join(project, 'node_modules/poki-mcp');
  await mkdir(packaged, { recursive: true }); await git(project, 'init'); await cp(join(installed, 'src'), join(packaged, 'src'), { recursive: true });
  await cp(join(installed, 'package.json'), join(packaged, 'package.json')); await copyCLI(packaged);
  // An installed npm package has no .git of its own, even inside another project's repository:
  // it names the package manager commands and the pkg.pr.new preview URL, and changes nothing.
  const download = await cli(packaged, ['update']);
  assert.equal(download.code, 0, download.stderr);
  // No release is on the npm registry, so no command may name the bare package: whoever registers
  // that name would run their code. Every install names the pkg.pr.new build of master.
  assert.match(download.stdout, /No release is published on the npm registry/);
  assert.match(download.stdout, /npm install -g https:\/\/pkg\.pr\.new\/ImSingee\/poki-mcp@master/);
  assert.match(download.stdout, /pnpm add -g https:\/\/pkg\.pr\.new\/ImSingee\/poki-mcp@master/);
  assert.match(download.stdout, /npx -y https:\/\/pkg\.pr\.new\/ImSingee\/poki-mcp@master mcp/);
  assert.doesNotMatch(download.stdout, /(add|install|update|npx -y)( -g)? poki-mcp\b/);
  assert.match(download.stdout, /poki doctor/);
  assert.doesNotMatch(download.stdout, /agent|git fetch|bin\/setup/i);
  assert.deepEqual(await readdir(packaged), ['bin', 'package.json', 'src']);
  t.diagnostic(`$ poki update (installed package)\n${download.stdout}`);
});
