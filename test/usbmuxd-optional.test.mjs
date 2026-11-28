// usbmuxd optional: a host without it (its socket missing or refusing) still lists its
// RemotePairing phones, and an empty inventory says USB is unavailable rather than failing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, value } from './fixture.mjs';

async function remoteFixture(t) {
  return fixture(t, {
    beforeStart: async dir => {
      const directory = join(dir, 'state/remote/wireless-1');
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'config.json'), JSON.stringify({ id: 'wireless-1', host: '192.0.2.50', port: 49152, pairing_file: join(directory, 'pairing.plist') }));
      await writeFile(join(dir, 'state/remote-devices.json'), JSON.stringify([{ id: 'wireless-1', name: 'Wireless iPhone', config_path: join(directory, 'config.json') }]));
    },
  });
}

test('without usbmuxd the RemotePairing iPhones are still listed', async t => {
  const f = await remoteFixture(t);
  await f.set({ usbmuxdDown: true, simulatorOnly: true });
  const listed = value(await f.call('list_devices'));
  assert.ok(listed.devices.some(device => device.id === 'wireless-1'), JSON.stringify(listed.devices));
  assert.equal(listed.notice, undefined, 'a listed phone is no empty inventory');
});

test('without usbmuxd and nothing paired, the notice says USB is unavailable and points to pair_device', async t => {
  const f = await fixture(t);
  await f.set({ usbmuxdDown: true, simulatorOnly: true });
  const listed = value(await f.call('list_devices'));
  assert.equal(listed.devices.filter(device => device.kind === 'physical').length, 0);
  assert.match(listed.notice, /usbmuxd is not running/);
  assert.match(listed.notice, /pair_device/);
});

test('a usbmuxd failure other than its absence still surfaces as an error rather than an empty list', async t => {
  const f = await fixture(t);
  await f.set({ usbmuxdError: true, simulatorOnly: true });
  const result = await f.call('list_devices');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /usbmuxd protocol broken/);
});

test('with usbmuxd up and nothing attached, the notice does not claim it is down', async t => {
  const f = await fixture(t);
  await f.set({ simulatorOnly: true });
  const listed = value(await f.call('list_devices'));
  assert.doesNotMatch(listed.notice ?? '', /usbmuxd is not running/);
});
