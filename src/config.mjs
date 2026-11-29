import { existsSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultStateDir = platform() === 'linux'
  ? join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local/state'), 'PokiMCP')
  : join(homedir(), 'Library/Application Support/PokiMCP');
export const stateDir = process.env.POKI_MCP_STATE_DIR ?? defaultStateDir;
export const endpointFile = join(stateDir, 'mcp.json');
// usbmuxd answered with an empty list. On macOS Finder uses the same device stack, so it is the first check.
export const noUsbDevice = platform() === 'linux'
  ? 'usbmuxd answered, but no iPhone is attached over USB. Connect it directly with a data cable, unlock it, and accept Trust This Computer. If it still does not appear, check that the usbmuxd service is running and that your user may access it. To use the iPhone without a cable, pair it over Wi-Fi with pair_device; usbmuxd\'s network (Wi-Fi sync) connections are not used.'
  : 'usbmuxd answered, but no iPhone is attached over USB. Check whether the iPhone appears in the Finder sidebar. If Finder does not show it either, macOS has not attached it: connect it directly with a data cable, unlock it, and accept Trust This Computer. To use the iPhone without a cable, pair it over Wi-Fi with pair_device; usbmuxd\'s network (Wi-Fi sync) connections are not used.';
// No usbmuxd answered at all: USB is unavailable on this host, but RemotePairing works without it.
export const noUsbmuxd = 'usbmuxd is not running, so no iPhone over USB can be seen. To use an iPhone without a cable, pair it over Wi-Fi with pair_device.';

// The native executables Poki runs. Each is looked up in this order: its explicit environment
// override, the source build (a checkout after ./bin/setup), then the prebuilt copy an npm package
// ships for this platform in prebuilt/<platform>-<arch>/. When none exists, the path reported is the
// one this installation is expected to have: the source build in a checkout (it has native/), the
// prebuilt copy in a package.
export const nativeBinaries = {
  'poki-native': { env: 'POKI_NATIVE', build: 'build/poki-native' },
  ocr: { build: 'build/ocr' },
  simulator: { build: 'build/simulator', platforms: ['darwin'] },
  'idevice-tools': { env: 'IDEVICE_TOOLS', build: '.deps/idevice/target/release/idevice-tools' },
  idevice_id: { build: '.deps/idevice/target/release/idevice_id' },
};
export const prebuiltDirectory = (base = root, os = process.platform, arch = process.arch) => join(base, 'prebuilt', `${os}-${arch}`);
export const sourceCheckout = (base = root, exists = existsSync) => exists(join(base, 'native'));
export function resolveBinary(name, { base = root, env = process.env, os = process.platform, arch = process.arch, exists = existsSync } = {}) {
  const entry = nativeBinaries[name];
  if (!entry) throw new Error(`Unknown native binary ${name}`);
  if (entry.env && env[entry.env]) return { path: env[entry.env], source: 'env' };
  const build = join(base, entry.build), prebuilt = join(prebuiltDirectory(base, os, arch), name);
  if (exists(build)) return { path: build, source: 'build' };
  if (exists(prebuilt)) return { path: prebuilt, source: 'prebuilt' };
  return { path: sourceCheckout(base, exists) ? build : prebuilt, source: 'missing' };
}
export const idevice = resolveBinary('idevice-tools').path;
export const pokiNative = resolveBinary('poki-native').path;
export const ocrBinary = resolveBinary('ocr').path;
export const simulatorBinary = resolveBinary('simulator').path;
// Appended to an error about a missing host component.
export const missingHint = sourceCheckout()
  ? 'Run poki doctor to see which components this host lacks; in a source checkout, ./bin/setup builds the native helpers.'
  : 'Run poki doctor to see which components this host lacks.';
