// native/devices.py reads usbmuxd's inventory. Wi-Fi sync ("Network") entries are never used:
// a phone without a cable is reached through Poki's own RemotePairing, so the inventory drops them.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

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
  const { stdout } = await promisify(execFile)('python3', [join(import.meta.dirname, '../native/devices.py')], { env: { ...process.env, POKI_USBMUXD_SOCKET: socket } });
  return JSON.parse(stdout);
}

test('a phone present only over Wi-Fi sync is not in the inventory', async t => {
  assert.deepEqual(await inventory(t, [{ id: 'phone-net', connection: 'Network' }]), []);
});

test('a phone attached over USB and Wi-Fi sync is listed once, over USB', async t => {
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

// No usbmuxd at all is not an inventory failure: a RemotePairing-only host has none. devices.py
// then prints an empty list and exits 3, which the daemon reads as zero USB devices.
async function withoutUsbmuxd(t, socket) {
  const failed = await promisify(execFile)('python3', [join(import.meta.dirname, '../native/devices.py')], { env: { ...process.env, POKI_USBMUXD_SOCKET: socket } })
    .then(() => assert.fail('devices.py succeeded without usbmuxd'), error => error);
  assert.equal(failed.code, 3, failed.stderr);
  assert.deepEqual(JSON.parse(failed.stdout), []);
  assert.equal(failed.stderr, '');
}

test('a missing usbmuxd socket is reported as no USB device with exit 3', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'poki-usbmuxd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await withoutUsbmuxd(t, join(dir, 'usbmuxd'));
});

test('a usbmuxd socket nobody listens on is reported as no USB device with exit 3', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'poki-usbmuxd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socket = join(dir, 'usbmuxd');
  // A bound socket file left behind by a stopped usbmuxd refuses connections.
  await promisify(execFile)('python3', ['-c', 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])', socket]);
  await withoutUsbmuxd(t, socket);
});
