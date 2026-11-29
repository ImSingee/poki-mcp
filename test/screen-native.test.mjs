// The daemon's side of media_subscribe (src/remote.mjs) against a helper that greets and then
// never confirms the subscription.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { nativeSubscribe } from '../src/remote.mjs';

const until = async (predicate, ms = 3000) => { const end = Date.now() + ms; while (!predicate()) { if (Date.now() > end) throw new Error('the stalled socket stayed open'); await new Promise(r => setTimeout(r, 10)); } };

// A RemotePairing helper's socket: the path the daemon derives from the device's config path.
async function stalledHelper(t) {
  const target = { id: 'stalled-phone', remote: `/nonexistent/${randomUUID()}/config.json` };
  const directory = `/tmp/poki-remote-${process.getuid()}`;
  await mkdir(directory, { mode: 0o700, recursive: true });
  const path = join(directory, createHash('sha256').update(target.remote).digest('hex').slice(0, 24) + '.sock');
  const sockets = new Set();
  const server = createServer(socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.resume(); socket.write(JSON.stringify({ pid: process.pid }) + '\n'); });
  server.listen(path);
  await once(server, 'listening');
  t.after(async () => { server.close(); await unlink(path).catch(() => {}); });
  return { target, sockets };
}

test('a helper that never confirms the subscription times out, and its socket is closed', async t => {
  const { target, sockets } = await stalledHelper(t);
  const started = performance.now();
  await assert.rejects(nativeSubscribe(target, () => {}, { timeoutMs: 300 }), /did not start in time/);
  assert.ok(performance.now() - started < 2000);
  await until(() => sockets.size === 0);
});

test('a cancelled screen_open ends a pending subscription at once', async t => {
  const { target, sockets } = await stalledHelper(t);
  const controller = new AbortController();
  const pending = nativeSubscribe(target, () => {}, { signal: controller.signal });
  setTimeout(() => controller.abort(new DOMException('Request cancelled', 'AbortError')), 100);
  await assert.rejects(pending, /cancelled/);
  await until(() => sockets.size === 0);
});

// A helper that confirms the subscription, then sends a status record, a frame and another status
// record, in its binary format (native/bridge/src/video.rs).
async function streamingHelper(t, records) {
  const target = { id: 'status-phone', remote: `/nonexistent/${randomUUID()}/config.json` };
  const directory = `/tmp/poki-remote-${process.getuid()}`;
  await mkdir(directory, { mode: 0o700, recursive: true });
  const path = join(directory, createHash('sha256').update(target.remote).digest('hex').slice(0, 24) + '.sock');
  const requests = [];
  const server = createServer(socket => {
    socket.write(JSON.stringify({ pid: process.pid }) + '\n');
    socket.once('data', line => {
      requests.push(JSON.parse(line.toString()));
      socket.write(JSON.stringify({ subscribed: true, codec: 'hevc', width: 180, height: 390, status: true }) + '\n');
      socket.write(Buffer.concat(records));
    });
    socket.on('error', () => {});
  });
  server.listen(path);
  await once(server, 'listening');
  t.after(async () => { server.close(); await unlink(path).catch(() => {}); });
  return { target, requests };
}
const record = (flags, seq, body) => {
  const out = Buffer.alloc(23 + body.length);
  out.writeUInt32BE(19 + body.length, 0); out[4] = flags; out.writeBigUInt64BE(BigInt(seq), 5);
  body.copy(out, 23);
  return out;
};
const statusRecord = value => record(8, 0, Buffer.from(JSON.stringify(value)));

test('the subscription asks for status records and hands them apart from the frames', async t => {
  const { target, requests } = await streamingHelper(t, [
    statusRecord({ media: 'down', error: 'The iPhone\'s screen video stopped.' }),
    record(1 | 4, 1, Buffer.from([0, 0, 0, 1, 0x26, 1, 0xaf])),
    statusRecord({ media: 'live' }),
  ]);
  const frames = [], statuses = [];
  const subscription = await nativeSubscribe(target, frame => frames.push(frame), { onStatus: status => statuses.push(status) });
  t.after(() => subscription.close());
  await until(() => statuses.length === 2 && frames.length === 1);
  assert.deepEqual(requests, [{ op: 'media_subscribe', status: true }]);
  assert.deepEqual(statuses, [{ media: 'down', error: 'The iPhone\'s screen video stopped.' }, { media: 'live' }]);
  assert.equal(frames[0].seq, 1);
  assert.equal(frames[0].key, true);
});
