import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { fixture, value } from './fixture.mjs';
import { Session } from '../src/device.mjs';

const A = 'fixture-phone', B = 'fixture-phone-2';
const text = result => result.content.map(block => block.text ?? '').join('\n');

test('with two phones nothing picks one: list_devices names no default and a call without device is refused', { timeout: 30000 }, async t => {
  // POKI_MCP_DEVICE used to pick a device; it is gone and changes nothing.
  const f = await fixture(t, { extraEnv: () => ({ POKI_MCP_DEVICE: B }) });
  await f.set({ twoPhones: true, label: 'Ready' });
  const listed = value(await f.call('list_devices'));
  assert.deepEqual(listed.devices.map(device => device.id).sort(), [A, B]);
  assert.equal(listed.default, undefined);
  for (const [name, args] of [['launch_app', { bundle_id: 'local.fixture' }], ['batch_commands', { commands: [{ tool: 'launch_app', arguments: { bundle_id: 'local.fixture' } }] }]]) {
    const result = await f.a.callTool({ name, arguments: args });
    assert.equal(result.isError, true, name);
    assert.match(text(result), /device/);
  }
  assert.equal((await f.events()).filter(event => event.op === 'launch_app').length, 0, 'nothing launches without a named device');
  const named = await f.call('launch_app', { device: B, bundle_id: 'local.fixture' });
  assert.notEqual(named.isError, true, text(named));
  assert.deepEqual((await f.events()).filter(event => event.op === 'launch_app').map(event => event.device), [B]);
});

test('one session taps two phones at the same time, and two taps on one phone keep their order', { timeout: 40000 }, async t => {
  const f = await fixture(t);
  await f.set({ twoPhones: true, label: 'Ready', tapDelayMs: 1000 });
  const tap = (device, x) => f.call('tap', { device, x, y: 10, verify: false });
  // Warm both phones' screen sizes so the taps below wait only for each other.
  await Promise.all([f.call('get_device_info', { device: A }), f.call('get_device_info', { device: B })]);
  const results = await Promise.all([tap(A, 10), tap(B, 10), tap(A, 20)]);
  for (const result of results) assert.notEqual(result.isError, true, text(result));
  const events = await f.events();
  const spans = events.filter(event => event.op === 'tap_start').map(start => ({ ...start, end: events.find(end => end.op === 'tap_end' && end.device === start.device && end.at >= start.at).at }));
  const onA = spans.filter(span => span.device === A), onB = spans.filter(span => span.device === B);
  assert.equal(onA.length, 2); assert.equal(onB.length, 1);
  assert.ok(onA[0].at < onB[0].end && onB[0].at < onA[0].end, `A and B overlap: ${JSON.stringify(spans)}`);
  assert.ok(onA[1].at >= onA[0].end, `A's second tap starts after its first ends: ${JSON.stringify(onA)}`);
  assert.ok(onA[0].x < onA[1].x, 'the tap sent first runs first');
});

test('a session holds leases on two phones; releasing one leaves the other and its work alone', { timeout: 40000 }, async t => {
  const f = await fixture(t);
  await f.set({ twoPhones: true, label: 'Ready' });
  const other = await f.connect();
  const leaseA = value(await f.call('acquire_device', { device: A, ttl_seconds: 60 }));
  const leaseB = value(await f.call('acquire_device', { device: B, ttl_seconds: 60 }));
  assert.ok(leaseA.lease_id && leaseB.lease_id && leaseA.lease_id !== leaseB.lease_id);
  assert.match(text(await f.call('acquire_device', { device: A })), /already holds a lease on fixture-phone/);
  for (const device of [A, B]) assert.match(text(await other.call('acquire_device', { device })), /occupied/, device);
  // Work in progress on B while A's lease is released.
  const onB = f.call('wait', { device: B, seconds: 1.5 });
  await sleep(200);
  const released = value(await f.call('release_device', { lease_id: leaseA.lease_id }));
  assert.equal(released.device, A);
  assert.equal(released.cancelled_operations, 0);
  assert.notEqual((await onB).isError, true, 'work on B carries on');
  assert.ok(value(await other.call('acquire_device', { device: A, ttl_seconds: 60 })).lease_id, 'A is free for another session');
  assert.ok(value(await f.call('renew_device', { lease_id: leaseB.lease_id, ttl_seconds: 60 })).lease_id, 'B is still held');
  assert.match(text(await other.call('tap', { device: B, x: 10, y: 10 })), /occupied/);
});

test('expiry of one lease does not stop the session\'s work on its other device', { timeout: 40000 }, async t => {
  const f = await fixture(t);
  await f.set({ twoPhones: true, label: 'Ready' });
  // B first, so A's short lease starts its clock right before the calls that outlast it.
  assert.ok(value(await f.call('acquire_device', { device: B, ttl_seconds: 60 })).lease_id);
  assert.ok(value(await f.call('acquire_device', { device: A, ttl_seconds: 3 })).lease_id);
  const [onA, onB] = await Promise.all([f.call('wait', { device: A, seconds: 20 }), f.call('wait', { device: B, seconds: 5 })]);
  assert.equal(onA._meta.stop_reason, 'expired');
  assert.notEqual(onB.isError, true, text(onB));
  assert.equal(value(onB).waited, 5);
});

test('cancel_device with a device stops only that device\'s work', { timeout: 40000 }, async t => {
  const f = await fixture(t);
  await f.set({ twoPhones: true, label: 'Ready' });
  const onA = f.call('wait', { device: A, seconds: 20 }), onB = f.call('wait', { device: B, seconds: 1.5 });
  await sleep(300);
  const cancelled = value(await f.call('cancel_device', { device: A }));
  assert.deepEqual(cancelled.devices, [A]);
  assert.equal((await onA)._meta.stop_reason, 'cancelled');
  assert.notEqual((await onB).isError, true);
});

// A shim numbers its calls; the daemon places them on their queues in that order. A call that takes no
// queue place (lease management) or was cancelled before it arrived is placed at once, and must not let
// a later call pass an earlier one that is still on its way.
test('a call placed after a gap does not let later calls past the gap', async () => {
  const session = new Session();
  const order = seq => ({ stream: 'shim', seq });
  let third = false;
  const waiting = session.inOrder(order(3)).then(() => { third = true; });
  session.placed(order(2));
  await sleep(50);
  assert.equal(third, false, 'call 3 waits for call 1');
  session.placed(order(1));
  await waiting;
  assert.equal(third, true);
  // A call that never arrives is skipped after the wait.
  const started = performance.now();
  await session.inOrder(order(5));
  assert.ok(performance.now() - started >= 400);
});

test('stopping one device\'s work leaves the background work a script started on another device', { timeout: 40000 }, async t => {
  const f = await fixture(t);
  await f.set({ twoPhones: true, label: 'Ready' });
  const script = f.call('run_code', { devices: [A, B], code: `await tools.start_recording({ device: ${JSON.stringify(B)} }); await tools.wait({ device: ${JSON.stringify(A)}, seconds: 20 }); return 'done';` });
  await f.until(log => log.includes('screencapture'));
  await sleep(300);
  const cancelled = value(await f.call('cancel_device', { device: A }));
  assert.deepEqual(cancelled.devices, [A]);
  await script;
  const stopped = await f.call('stop_recording', { device: B });
  assert.notEqual(stopped.isError, true, `B still records: ${text(stopped)}`);
});

