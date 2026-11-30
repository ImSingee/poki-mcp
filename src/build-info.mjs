import { existsSync, readFileSync } from 'node:fs';
import { readdir, stat, access, constants, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { join, relative } from 'node:path';
import { root, pokiNative, nativeBinaries } from './config.mjs';

export const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const execute = promisify(execFile);
// The bridge this installation runs: a source build, a package's prebuilt copy, or POKI_NATIVE.
const bridge = pokiNative;
const sourceBridge = join(root, nativeBinaries['poki-native'].build);

async function codeMarker() {
  const files = (await readdir(join(root, 'src'), { recursive: true }))
    .filter(file => file.endsWith('.mjs')).map(file => join('src', file));
  files.push('package.json', relative(root, bridge));
  return JSON.stringify(await Promise.all(files.sort().map(async file => {
    const info = await stat(join(root, file)).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    return [file, info && [info.mtimeMs, info.ctimeMs, info.size, info.ino]];
  })));
}

const startupCode = await codeMarker();
// Identifies the code this process loaded, so a shim can tell whether a running daemon loaded the same.
const fingerprint = marker => createHash('sha256').update(marker).digest('hex').slice(0, 16);
export const codeFingerprint = fingerprint(startupCode);
// The code on disk now, which a running daemon must match (see daemon-launch.mjs).
export const currentCodeFingerprint = async () => fingerprint(await codeMarker());

// How this process was started: 'auto' when a stdio shim started it (daemon.mjs --auto), which a
// shim replaces by itself; 'manual' for npm start, which only its operator restarts.
let serviceStart = 'manual';
export function setServiceStart(value) { serviceStart = value; }
// Thrown before a tool touches a device, so the call can be sent again to a restarted service.
export async function requireCurrentCode() {
  if (await codeMarker() !== startupCode) {
    throw Object.assign(new Error(serviceStart === 'auto'
      ? 'The service is running old code: its files changed after it started. It is replaced once it is idle; send the call again.'
      : 'The service is running old code. Stop the running service and restart it with npm start.'), { code: 'stale_code', serviceStart });
  }
}

async function installedCommit() {
  // A container image has no git, so its build records the commit in build/commit (or POKI_BUILD_COMMIT);
  // an npm package records the commit its prebuilt binaries came from in prebuilt/commit.
  const file = async name => (await readFile(join(root, name), 'utf8').catch(() => '')).trim();
  const recorded = async () => process.env.POKI_BUILD_COMMIT?.trim() || await file('build/commit') || await file('prebuilt/commit') || 'unknown';
  // Only this installation's own checkout counts: a package installed inside another project's Git
  // repository must not report that project's commit.
  return existsSync(join(root, '.git'))
    ? execute('git', ['rev-parse', 'HEAD'], { cwd: root, timeout: 1000 }).then(result => result.stdout.trim() || recorded(), recorded)
    : recorded();
}

// The handshake and status describe the build this process loaded, even after an in-place update.
export const commit = await installedCommit();
// Preview builds of the same package version share a monotonically increasing workflow run number.
export const previewBuild = Number(await readFile(join(root, 'prebuilt/build-number'), 'utf8').catch(() => '')) || undefined;

export async function buildInfo() {
  const native = await stat(bridge).catch(() => null);
  return { commit, native_build: native?.mtime.toISOString() ?? 'unknown' };
}

export async function warnIfNativeStale() {
  // Only a source build can lag behind its sources; a prebuilt or POKI_NATIVE bridge is not compared.
  if (bridge !== sourceBridge) return;
  const native = await stat(bridge).catch(() => null);
  if (!native) return;
  const directory = join(root, 'native/bridge');
  const files = await readdir(directory, { recursive: true }).catch(() => []);
  for (const file of files.filter(file => /(?:\.rs|Cargo\.toml|Cargo\.lock)$/.test(file) && !file.split('/').includes('target'))) {
    const source = await stat(join(directory, file)).catch(() => null);
    if (source?.mtimeMs > native.mtimeMs) {
      console.error('Warning: build/poki-native is older than its source; run ./bin/build-native when the device is available. Continuing with the existing bridge.');
      return;
    }
  }
}
