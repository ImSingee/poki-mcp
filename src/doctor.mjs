// poki doctor: which host components this installation needs are present. It starts nothing: a
// running service for the state directory is only asked for its status.
import { execFile, spawnSync } from 'node:child_process';
import { access, constants, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { root, stateDir, resolveBinary, sourceCheckout, prebuiltDirectory } from './config.mjs';

const run = promisify(execFile);
const linux = process.platform === 'linux', mac = process.platform === 'darwin';

// The hints name the packages of the common distributions, as bin/setup does.
const hints = {
  node: 'Install Node.js 24 or newer from https://nodejs.org or with your package manager.',
  ffmpeg: mac ? 'Install FFmpeg, which includes ffprobe: brew install ffmpeg.' : 'Install FFmpeg, which includes ffprobe, with your package manager (Arch: sudo pacman -S ffmpeg; Debian/Ubuntu: sudo apt install ffmpeg).',
  plist: 'Install libplist for plistutil (Arch: sudo pacman -S libplist; Debian/Ubuntu: sudo apt install libplist-utils).',
  zip: 'Install zip and unzip (Arch: sudo pacman -S zip unzip; Debian/Ubuntu: sudo apt install zip unzip).',
  usbmuxd: linux ? 'Install and start usbmuxd (Arch: sudo pacman -S usbmuxd; Debian/Ubuntu: sudo apt install usbmuxd), then connect the iPhone by cable.' : 'usbmuxd is part of macOS; connect the iPhone by cable and check that Finder shows it.',
  tesseract: 'Install tesseract with the chi_sim, eng and jpn language data (Arch: sudo pacman -S tesseract tesseract-data-chi_sim tesseract-data-eng tesseract-data-jpn; Debian/Ubuntu: sudo apt install tesseract-ocr tesseract-ocr-chi-sim tesseract-ocr-jpn).',
  zenity: 'Install zenity (Arch: sudo pacman -S zenity; Debian/Ubuntu: sudo apt install zenity) on a host with a desktop session, or run poki mcp --approval-mode host to let the MCP client approve sensitive tools.',
  pymobiledevice3: 'Install pymobiledevice3 (pipx install pymobiledevice3, or pip install pymobiledevice3), or point POKI_PYMOBILEDEVICE3 at it.',
  mdns: 'Install avahi and nss-mdns, start avahi-daemon and add mdns4_minimal to the hosts line of /etc/nsswitch.conf (Arch: sudo pacman -S avahi nss-mdns; Debian/Ubuntu: sudo apt install avahi-daemon libnss-mdns). An IP address works without them.',
  xcode: 'Install the full Xcode from the App Store, open it once, then run: sudo xcode-select -s /Applications/Xcode.app/Contents/Developer && sudo xcodebuild -runFirstLaunch',
};

function binaryHint() {
  if (sourceCheckout()) return 'Run ./bin/setup in this checkout; it builds the native helpers.';
  const platform = `${process.platform}-${process.arch}`;
  return existsSync(prebuiltDirectory())
    ? 'Reinstall the poki-mcp package (npm install -g https://pkg.pr.new/ImSingee/poki-mcp@master, or the URL you installed it from); its prebuilt helpers are incomplete.'
    : `The poki-mcp package ships prebuilt helpers for linux-x64, linux-arm64 and darwin-arm64, not ${platform}. Build from source instead: see docs/install.md.`;
}

// The first executable of that name on PATH, as a shell would find it.
export async function findCommand(name, env = process.env) {
  if (name.includes('/')) return access(name, constants.X_OK).then(() => name, () => undefined);
  for (const directory of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(directory, name);
    try { await access(candidate, constants.X_OK); if ((await stat(candidate)).isFile()) return candidate; } catch {}
  }
  return undefined;
}

const item = (id, name, required, affects, extra) => ({ id, name, required, affects, ...extra });
const present = (check, detail) => ({ ...check, status: 'ok', detail });
const absent = (check, detail, hint) => ({ ...check, status: check.required ? 'missing' : 'optional-missing', detail, hint });

async function commandCheck(check, command, hint, env) {
  const path = await findCommand(command, env);
  return path ? present(check, path) : absent(check, `${command} is not on PATH.`, hint);
}

async function nativeCheck(name, affects) {
  const check = item(name, name, true, affects);
  const { path, source } = resolveBinary(name);
  const where = source === 'missing' ? path : `${path} (${source === 'env' ? 'environment override' : source === 'build' ? 'source build' : 'prebuilt'})`;
  try { await access(path, constants.X_OK); }
  catch { return absent(check, `${path} is missing or not executable.`, source === 'env' ? `Point ${name === 'poki-native' ? 'POKI_NATIVE' : 'IDEVICE_TOOLS'} at an executable, or unset it.` : binaryHint()); }
  if (name !== 'poki-native') return present(check, where);
  try {
    const { stdout } = await run(path, ['--version'], { timeout: 10000 });
    if (!/^poki-native \S+/.test(stdout)) throw new Error(`unexpected --version output: ${stdout.trim().slice(0, 200)}`);
    return present(check, `${stdout.trim()}, ${where}`);
  } catch (error) {
    return absent(check, `${where} does not run: ${(error.stderr || error.message || '').trim().slice(0, 300)}`, binaryHint());
  }
}

async function stateCheck() {
  const check = item('state_dir', 'State directory', true, 'everything: the service keeps its endpoint, pairing records and logs there');
  let directory = stateDir;
  while (!existsSync(directory) && dirname(directory) !== directory) directory = dirname(directory);
  try {
    await access(directory, constants.W_OK | constants.X_OK);
    return present(check, directory === stateDir ? `${stateDir} is writable.` : `${stateDir} does not exist yet; the service creates it in ${directory}.`);
  } catch {
    return absent(check, `${directory} is not writable.`, 'Choose a writable state directory with poki mcp --state-dir DIR (or POKI_MCP_STATE_DIR), and pass the same one to poki doctor.');
  }
}

async function sharpCheck() {
  const check = item('sharp', 'sharp (image library)', true, 'screenshots, OCR input and the screen panel');
  try { await import('sharp'); return present(check, 'loads'); }
  catch (error) { return absent(check, `sharp does not load: ${error.message.split('\n')[0]}`, 'Reinstall the package with its optional dependencies (sharp\'s prebuilt @img packages), for example npm install --include=optional.'); }
}

async function usbmuxdCheck(native) {
  const check = item('usbmuxd', 'usbmuxd', false, 'iPhones connected by USB only; RemotePairing over Wi-Fi works without it');
  if (native.status !== 'ok') return absent(check, 'Not checked: poki-native does not run.', hints.usbmuxd);
  try {
    const { stdout } = await run(resolveBinary('poki-native').path, ['--list-usb'], { timeout: 10000 });
    const usb = JSON.parse(stdout);
    if (usb.usbmuxd === false) return absent(check, `No usbmuxd answers at ${process.env.POKI_USBMUXD_SOCKET ?? '/var/run/usbmuxd'}.`, hints.usbmuxd);
    return present(check, `answers; ${usb.devices.length} iPhone${usb.devices.length === 1 ? '' : 's'} attached by USB.`);
  } catch (error) {
    return absent(check, `usbmuxd did not answer: ${(error.stderr || error.message || '').trim().slice(0, 300)}`, hints.usbmuxd);
  }
}

async function tesseractCheck(env) {
  const check = item('tesseract', 'tesseract and its chi_sim, eng and jpn data', false, 'screen text recognition: tap_text, wait_for and scroll_to on text the accessibility tree lacks (canvases, images), and the screenshot prompt check');
  const path = await findCommand('tesseract', env);
  if (!path) return absent(check, 'tesseract is not on PATH.', hints.tesseract);
  const result = spawnSync(path, ['--list-langs'], { encoding: 'utf8', timeout: 10000, env });
  const langs = new Set(`${result.stdout ?? ''}\n${result.stderr ?? ''}`.split('\n').map(line => line.trim()).filter(line => line && !/\s/.test(line)));
  const wanted = (env.POKI_OCR_LANGS || 'chi_sim+eng+jpn').split('+');
  const missing = wanted.filter(lang => !langs.has(lang));
  return missing.length ? absent(check, `${path} lacks the language data ${missing.join(', ')}.`, hints.tesseract) : present(check, `${path} with ${wanted.join(', ')}`);
}

async function zenityCheck(env) {
  const check = item('zenity', 'zenity and a display', false, 'approval dialogs for sensitive tools in ask mode');
  const path = await findCommand('zenity', env);
  if (!path) return absent(check, 'zenity is not on PATH.', hints.zenity);
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return absent(check, `${path} is installed, but neither DISPLAY nor WAYLAND_DISPLAY is set, so no dialog can open.`, hints.zenity);
  return present(check, path);
}

async function mdnsCheck() {
  const check = item('mdns', 'avahi and nss-mdns', false, 'RemotePairing hosts given as .local names');
  const nsswitch = await readFile('/etc/nsswitch.conf', 'utf8').catch(() => '');
  const hosts = nsswitch.split('\n').find(line => /^\s*hosts\s*:/.test(line)) ?? '';
  const avahi = ['/run/avahi-daemon/socket', '/var/run/avahi-daemon/socket'].find(path => existsSync(path));
  if (!/\bmdns/.test(hosts)) return absent(check, 'The hosts line of /etc/nsswitch.conf has no mdns entry, so .local names do not resolve.', hints.mdns);
  if (!avahi) return absent(check, 'avahi-daemon is not running.', hints.mdns);
  return present(check, `${hosts.trim()}; ${avahi}`);
}

async function xcodeCheck() {
  const check = item('xcode', 'Xcode (xcrun devicectl and simctl)', false, 'the iOS Simulator, build_and_run, and the devicectl paths for physical iPhones (crash logs, app containers, terminate_app)');
  const found = [];
  for (const tool of ['devicectl', 'simctl']) {
    const result = spawnSync('xcrun', ['--find', tool], { encoding: 'utf8', timeout: 15000 });
    if (result.status !== 0) return absent(check, `xcrun cannot find ${tool}${result.error ? ` (${result.error.code})` : ''}.`, hints.xcode);
    found.push(result.stdout.trim());
  }
  return present(check, found.join(', '));
}

// The service for this state directory, if one runs: never started here. When it answers, its status
// and device count come through the stdio server with autostart off.
async function daemonReport() {
  const { runningDaemon } = await import('./daemon-launch.mjs');
  let running;
  try { running = await runningDaemon(); }
  catch (error) { return { running: true, error: error.message }; }
  if (!running?.info) return { running: false };
  const report = { running: true, pid: running.info.pid, version: running.info.version, approval_mode: running.info.approval_mode, stale: running.info.stale };
  const { Client } = await import('@modelcontextprotocol/client');
  const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio');
  const client = new Client({ name: 'poki-doctor', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'src/stdio.mjs')], env: { ...process.env, POKI_MCP_AUTOSTART: '0', POKI_MCP_SESSION: 'doctor' }, stderr: 'ignore' }));
    const text = result => { if (result.isError) throw new Error(result.content?.find(c => c.type === 'text')?.text ?? 'the call failed'); return JSON.parse(result.content.find(c => c.type === 'text').text); };
    const status = text(await client.callTool({ name: 'poki_mcp_status', arguments: {} }, { timeout: 60000 }));
    report.status = { implementation: status.implementation, commit: status.commit, native_build: status.native_build, total_tools: status.total_tools, approval_mode: status.approval_mode, devices: status.devices, ...(status.update ? { update: status.update } : {}) };
    const listed = text(await client.callTool({ name: 'list_devices', arguments: {} }, { timeout: 60000 }));
    report.listed_devices = listed.devices?.length ?? 0;
  } catch (error) {
    report.error = error.message;
  } finally { await client.close().catch(() => {}); }
  return report;
}

export async function doctor({ env = process.env } = {}) {
  const { version, buildInfo } = await import('./build-info.mjs');
  const checks = [];
  const major = Number(process.versions.node.split('.')[0]);
  const node = item('node', 'Node.js 24 or newer', true, 'everything');
  checks.push(major >= 24 ? present(node, process.version) : absent(node, `${process.version} is older than 24.`, hints.node));
  const native = await nativeCheck('poki-native', 'every physical iPhone: screenshots, accessibility, input, pairing and the USB inventory');
  checks.push(native);
  checks.push(await nativeCheck('idevice-tools', 'physical iPhones: lockdown reads, screen recording, location simulation and the clipboard'));
  checks.push(await nativeCheck('ocr', mac ? 'screen text recognition (Apple Vision)' : 'screen text recognition (runs tesseract)'));
  if (mac) checks.push(await nativeCheck('simulator', 'the iOS Simulator: its accessibility tree, input and clipboard'));
  checks.push(await sharpCheck());
  checks.push(await stateCheck());
  checks.push(await commandCheck(item('ffmpeg', 'ffmpeg', true, 'record_screen, and the H.264/JPEG fallback of the screen panel'), 'ffmpeg', hints.ffmpeg, env));
  checks.push(await commandCheck(item('ffprobe', 'ffprobe', true, 'record_screen (checks the finished recording)'), 'ffprobe', hints.ffmpeg, env));
  if (linux) {
    checks.push(await commandCheck(item('plistutil', 'plistutil', true, 'install_app, app containers and property lists on Linux'), 'plistutil', hints.plist, env));
    for (const tool of ['zip', 'unzip']) checks.push(await commandCheck(item(tool, tool, true, 'install_app and app container export on Linux'), tool, hints.zip, env));
  }
  checks.push(await usbmuxdCheck(native));
  if (linux) {
    checks.push(await tesseractCheck(env));
    checks.push(await zenityCheck(env));
    checks.push(await commandCheck(item('pymobiledevice3', 'pymobiledevice3', false, 'iPhones by USB on Linux: the one-time developer disk image installation (bin/prepare-device.mjs), terminate_app, crash logs and app container export'), env.POKI_PYMOBILEDEVICE3 || 'pymobiledevice3', hints.pymobiledevice3, env));
    checks.push(await mdnsCheck());
  }
  if (mac) checks.push(await xcodeCheck());
  const missing = checks.filter(check => check.status === 'missing');
  const { commit } = await buildInfo();
  return {
    ok: missing.length === 0, version, commit, platform: `${process.platform}-${process.arch}`,
    installation: sourceCheckout() ? 'source checkout' : 'package', root, state_dir: stateDir,
    checks, daemon: await daemonReport(),
  };
}

const label = { ok: 'ok', missing: 'MISSING', 'optional-missing': 'optional' };
export function formatDoctor(report) {
  const lines = [`Poki MCP ${report.version} (${report.commit}), ${report.installation} at ${report.root}, ${report.platform}`, `State directory: ${report.state_dir}`, ''];
  for (const check of report.checks) {
    lines.push(`${label[check.status].padEnd(9)}${check.name}: ${check.detail}`);
    if (check.status !== 'ok') lines.push(`${' '.repeat(9)}Affects: ${check.affects}.`, `${' '.repeat(9)}${check.hint}`);
  }
  lines.push('');
  const { daemon } = report;
  if (!daemon.running) lines.push('Service: none runs for this state directory. The first tool call from an MCP client starts it.');
  else {
    lines.push(`Service: pid ${daemon.pid ?? 'unknown'}, version ${daemon.version ?? 'unknown'}, approval mode ${daemon.approval_mode ?? 'unknown'}${daemon.stale ? ', running older code than is on disk' : ''}.`);
    if (daemon.status) lines.push(`  ${daemon.status.implementation} (${daemon.status.commit}), ${daemon.status.total_tools} tools, ${daemon.listed_devices} device${daemon.listed_devices === 1 ? '' : 's'} listed.${daemon.status.update ? ` Update available: ${daemon.status.update.version}; run ${daemon.status.update.command}.` : ''}`);
    if (daemon.error) lines.push(`  It did not report its status: ${daemon.error}`);
  }
  const missing = report.checks.filter(check => check.status === 'missing').length;
  const optional = report.checks.filter(check => check.status === 'optional-missing').length;
  lines.push(missing ? `${missing} required component${missing === 1 ? ' is' : 's are'} missing.` : `All required components are present${optional ? `; ${optional} optional one${optional === 1 ? ' is' : 's are'} missing, which only the features named above need` : ''}.`);
  return lines.join('\n');
}
