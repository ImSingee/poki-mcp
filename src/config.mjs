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
export const idevice = process.env.IDEVICE_TOOLS
  ?? join(root, '.deps/idevice/target/release/idevice-tools');
export const pokiNative = process.env.POKI_NATIVE ?? join(root, 'build/poki-native');
