// poki-native --list-usb reads usbmuxd's inventory. Wi-Fi sync ("Network") entries are never used:
// a phone without a cable is reached through Poki's own RemotePairing, so the inventory drops them.
// It runs the real helper this installation resolves (a source build or a package's prebuilt copy).
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { pokiNative } from '../src/config.mjs';

const skip = !existsSync(pokiNative) && `${pokiNative} is not built`;
const listUsb = socket => promisify(execFile)(pokiNative, ['--list-usb'], { env: { ...process.env, POKI_USBMUXD_SOCKET: socket } });

// A minimal usbmuxd: it reads one ListDevices request and answers with the given devices.
// The protocol is a 16-byte little-endian header (length, version, kind, tag) and a plist.
async function fakeUsbmuxd(t, devices) {
  const dir = await mkdtemp(join(tmpdir(), 'poki-usbmuxd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'usbmuxd');
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>MessageType</key><string>Attached</string>
<key>Number</key><integer>0</integer>
<key>DeviceList</key><array>
${devices.map(({ id, connection }) => `<dict><key>DeviceID</key><integer>1</integer><key>Properties</key><dict><key>SerialNumber</key><string>${id}</string><key>ConnectionType</key><string>${connection}</string></dict></dict>`).join('\n')}
</array>
</dict></plist>`;
  const server = net.createServer(socket => {
    socket.once('data', () => {
      const body = Buffer.from(plist, 'utf8');
      const header = Buffer.alloc(16);
      header.writeUInt32LE(body.length + 16, 0);
      header.writeUInt32LE(1, 4);
      header.writeUInt32LE(8, 8);
      header.writeUInt32LE(1, 12);
      socket.end(Buffer.concat([header, body]));
    });
  });
  await new Promise(resolve => server.listen(path, resolve));
  t.after(() => server.close());
  return path;
}

async function inventory(t, devices) {
  const socket = await fakeUsbmuxd(t, devices);
  const { stdout } = await listUsb(socket);
  const listed = JSON.parse(stdout);
  assert.equal(listed.usbmuxd, true);
  return listed.devices;
}

test('a phone present only over Wi-Fi sync is not in the inventory', { skip }, async t => {
  assert.deepEqual(await inventory(t, [{ id: 'phone-net', connection: 'Network' }]), []);
});

test('a phone attached over USB and Wi-Fi sync is listed once, over USB', { skip }, async t => {
  const devices = await inventory(t, [
    { id: 'phone-a', connection: 'Network' },
    { id: 'phone-a', connection: 'USB' },
    { id: 'phone-b', connection: 'USB' },
  ]);
  assert.deepEqual(devices, [
    { id: 'phone-a', connection: 'USB' },
    { id: 'phone-b', connection: 'USB' },
  ]);
});

// No usbmuxd at all is not an inventory failure: a RemotePairing-only host has none. The helper
// then answers usbmuxd: false with no devices, which the daemon reads as zero USB devices and
// tells apart from a usbmuxd that answered with none.
async function withoutUsbmuxd(t, socket) {
  const { stdout, stderr } = await listUsb(socket);
  assert.deepEqual(JSON.parse(stdout), { usbmuxd: false, devices: [] });
  assert.equal(stderr, '');
}

test('a missing usbmuxd socket is reported as no usbmuxd and no USB device', { skip }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'poki-usbmuxd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await withoutUsbmuxd(t, join(dir, 'usbmuxd'));
});

test('a usbmuxd socket nobody listens on is reported as no usbmuxd and no USB device', { skip }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'poki-usbmuxd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socket = join(dir, 'usbmuxd');
  // A bound socket file left behind by a stopped usbmuxd refuses connections: this process dies
  // while listening, so nothing removes the file.
  await promisify(execFile)(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(socket)}, () => process.kill(process.pid, 'SIGKILL'))`]).catch(error => { if (error.signal !== 'SIGKILL') throw error; });
  assert.ok(existsSync(socket), 'the stale socket file remains');
  await withoutUsbmuxd(t, socket);
});

test('a usbmuxd that answers with no device is distinct from no usbmuxd', { skip }, async t => {
  const socket = await fakeUsbmuxd(t, []);
  assert.deepEqual(JSON.parse((await listUsb(socket)).stdout), { usbmuxd: true, devices: [] });
});

test('a usbmuxd that rejects ListDevices is an error, not an empty inventory', { skip }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'poki-usbmuxd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'usbmuxd');
  const body = Buffer.from('<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>MessageType</key><string>Result</string><key>Number</key><integer>3</integer></dict></plist>');
  const server = net.createServer(socket => socket.once('data', () => {
    const header = Buffer.alloc(16);
    for (const [index, field] of [body.length + 16, 1, 8, 1].entries()) header.writeUInt32LE(field, index * 4);
    socket.end(Buffer.concat([header, body]));
  }));
  await new Promise(resolve => server.listen(path, resolve));
  t.after(() => server.close());
  const failed = await listUsb(path).then(() => assert.fail('the inventory succeeded'), error => error);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /usbmuxd rejected ListDevices/);
});

test('poki-native --version names the helper and its version', { skip }, async () => {
  const { stdout } = await promisify(execFile)(pokiNative, ['--version']);
  assert.match(stdout, /^poki-native \d+\.\d+\.\d+\n$/);
});
