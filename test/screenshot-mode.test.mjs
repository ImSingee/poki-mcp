// set_screenshot_mode: screenshots from the iPhone's screen video (src/stream/screenshots.mjs),
// against a fake helper that answers as native/bridge does, and with the real ffmpeg.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { listenAsRemoteHelper } from './support/remote-socket.mjs';
import { sampleFrames, fakeNative } from './stream-fixture.mjs';

const state = await mkdtemp(join(tmpdir(), 'poki-shots-'));
process.env.POKI_MCP_STATE_DIR = state;
test.after(() => rm(state, { recursive: true, force: true }));
const { Coordination } = await import('../src/coordination.mjs');
const { Session, DeviceContext } = await import('../src/device.mjs');
const { Screens } = await import('../src/stream/hub.mjs');
const { StreamScreenshots, streamScreenshots, sameScreen, decodeKeyFrame } = await import('../src/stream/screenshots.mjs');
const { work } = await import('../src/work.mjs');

const until = async (predicate, ms = 5000) => { const end = Date.now() + ms; while (!predicate()) { if (Date.now() > end) throw new Error('Timed out'); await delay(5); } };
const frames = sampleFrames(), keys = frames.filter(frame => frame.key);
const size = { width: 60, height: 130, pixels: { width: 180, height: 390 } };

// A stream whose phone answers key frame requests, with the key frame `answer()` picks.
function phone({ answers = true, reset = false } = {}) {
  const native = fakeNative(), phone = { native, answers, reset, seq: 0, picture: 0 };
  phone.send = (extra = {}) => native.subscriptions.at(-1).send({ ...keys[phone.picture % keys.length], seq: ++phone.seq, reset: false, ...extra });
  phone.deps = {
    subscribe: async (...args) => { const subscription = await native.subscribe(...args); setTimeout(() => phone.send({ reset: true }), 5); return subscription; },
    keyframe: async target => { const reply = await native.keyframe(target); if (phone.answers) setTimeout(() => phone.send({ reset: phone.reset }), 20); return reply; },
  };
  phone.screens = new Screens({ ...phone.deps, ttlMs: 200, ffmpeg: async () => false });
  phone.shots = new StreamScreenshots({ screens: phone.screens, decode: async key => ({ key, pixels: Buffer.alloc(180 * 390 * 3, key.seq), width: 180, height: 390 }) });
  return phone;
}
const target = { id: 'shots-phone', kind: 'physical' };
const measure = async () => size;

test('a screenshot is a key frame sent after it was asked for, never the cached picture or a late answer', { timeout: 20000 }, async t => {
  const p = phone();
  t.after(() => p.screens.closeAll());
  await p.shots.start(target, { measure });
  const hub = p.screens.hubs.get(target.id);
  const cached = hub.key.seq;
  const first = await hub.freshKeyFrame();
  assert.ok(first.seq > cached, 'the cached key frame was returned');
  // A viewer's own request is still unanswered: its late answer shows the screen from before the call.
  p.answers = false;
  await delay(1100);
  hub.requestKeyframe('hevc');
  const pending = hub.freshKeyFrame();
  await delay(100);
  p.send(); const late = p.seq;
  p.answers = true;
  assert.ok((await pending).seq > late, 'the answer to an earlier request was taken for a new picture');
});

test('screenshots asked for together share one key frame request, and a later one gets its own', { timeout: 20000 }, async t => {
  const p = phone();
  t.after(() => p.screens.closeAll());
  await p.shots.start(target, { measure });
  const hub = p.screens.hubs.get(target.id), before = p.native.keyframes.length;
  const controller = new AbortController();
  const cancelled = hub.freshKeyFrame({ signal: controller.signal });
  const [a, b] = [hub.freshKeyFrame(), hub.freshKeyFrame()];
  controller.abort(new DOMException('cancelled', 'AbortError'));
  await assert.rejects(cancelled, /cancelled/);
  await until(() => p.native.keyframes.length === before + 1);
  const c = hub.freshKeyFrame();
  assert.equal((await a).seq, (await b).seq);
  assert.ok((await c).seq > (await a).seq, 'a call made after the request went out took its picture');
  assert.equal(p.native.keyframes.length, before + 2);
});

test('the mode is refused, and its stream closed, when the phone never answers or only a restart brings a key frame', { timeout: 30000 }, async t => {
  const silent = phone({ answers: false }), restarting = phone({ reset: true });
  for (const [p, message] of [[silent, /did not send a current picture/], [restarting, /did not answer a key frame request/]]) {
    t.after(() => p.screens.closeAll());
    await assert.rejects(p.shots.start(target, { measure }), message);
    assert.equal(p.shots.active(target.id), false);
    assert.equal(p.screens.active, 0);
  }
  const other = phone();
  t.after(() => other.screens.closeAll());
  await assert.rejects(other.shots.start(target, { measure: async () => ({ width: 100, height: 130, pixels: { width: 300, height: 390 } }) }), /does not match/);
  assert.equal(other.screens.active, 0);
});

test('the mode outlives a viewer lease and the panel idle pause, and ends at its deadline or with the device', { timeout: 30000 }, async t => {
  const before = process.env.POKI_SCREEN_IDLE_MINUTES;
  process.env.POKI_SCREEN_IDLE_MINUTES = '0.001';
  t.after(() => { if (before === undefined) delete process.env.POKI_SCREEN_IDLE_MINUTES; else process.env.POKI_SCREEN_IDLE_MINUTES = before; });
  const p = phone();
  t.after(() => p.screens.closeAll());
  await p.shots.start(target, { measure, minutes: 1 });
  await delay(700);
  assert.equal(p.screens.active, 1, 'the stream ended with the mode still on');
  // Set again: a new deadline on the same stream.
  await p.shots.start(target, { measure, minutes: 0.005 });
  assert.equal(p.native.subscriptions.length, 1);
  await until(() => !p.shots.active(target.id), 2000);
  assert.equal(p.screens.active, 0);
  assert.equal(await p.shots.capture(target.id, { measure }), undefined);
  assert.match(p.shots.takeNotice(target.id), /time ran out/);
  assert.equal(p.shots.takeNotice(target.id), undefined, 'said once');
  await p.shots.start(target, { measure });
  p.screens.closeDevice(target.id);
  assert.equal(p.shots.active(target.id), false);
  assert.match(p.shots.takeNotice(target.id), /disconnected/);
});

test('a stream that drops or stops answering gives a fallback at once or after one wait, never an old picture', { timeout: 30000 }, async t => {
  const p = phone();
  p.screens.deps.downGraceMs = 10;
  p.shots.retryAfterMs = 300;
  t.after(() => p.screens.closeAll());
  await p.shots.start(target, { measure });
  p.native.subscriptions[0].status({ media: 'down', error: 'Wi-Fi lost' });
  await delay(30);
  assert.deepEqual(await p.shots.capture(target.id, { measure }), { fallback: 'Wi-Fi lost' });
  p.native.subscriptions[0].status({ media: 'live' });
  assert.ok((await p.shots.capture(target.id, { measure })).png);
  p.answers = false;
  assert.match((await p.shots.capture(target.id, { measure })).fallback, /did not send a current picture/);
  const started = performance.now();
  assert.ok((await p.shots.capture(target.id, { measure })).fallback);
  assert.ok(performance.now() - started < 100, 'every screenshot waits for the same timeout');
  p.answers = true;
  await delay(350);
  assert.ok((await p.shots.capture(target.id, { measure })).png, 'the video was not used again');
});

test('a rotated screen whose video is not rotated is measured through the screenshot service', { timeout: 30000 }, async t => {
  const p = phone();
  t.after(() => p.screens.closeAll());
  await p.shots.start(target, { measure });
  const shot = await p.shots.capture(target.id, { measure });
  assert.deepEqual([shot.width, shot.height], [60, 130]);
  p.shots.noteOrientation(target.id, true);
  const landscape = { width: 130, height: 60, pixels: { width: 390, height: 180 } };
  assert.deepEqual((await p.shots.capture(target.id, { measure: async () => landscape })).frame, landscape);
  assert.deepEqual((await p.shots.capture(target.id, { measure: async () => size })).frame, size);
  assert.ok((await p.shots.capture(target.id, { measure })).png, 'turned back, the video is used again');
});

test('turned on while the app is landscape and its video is not, the first screenshot already has the screen\'s shape', { timeout: 20000 }, async t => {
  const p = phone(), landscape = { width: 130, height: 60, pixels: { width: 390, height: 180 } };
  t.after(() => p.screens.closeAll());
  await p.shots.start(target, { measure: async () => landscape });
  assert.deepEqual((await p.shots.capture(target.id, { measure: async () => landscape })).frame, landscape);
});

test('a key frame that arrives before the helper confirms the request is taken', { timeout: 20000 }, async t => {
  const p = phone(), { keyframe } = p.native;
  p.screens.deps.keyframe = async target => { p.send(); await delay(30); return keyframe(target); };
  t.after(() => p.screens.closeAll());
  await p.shots.start(target, { measure });
  assert.equal(p.native.keyframes.length, 1, 'the answer was missed and asked for again');
});

// Measured on an iPhone: a 1320 x 2868 screen in a 1328 x 2896 video, black at the right and the bottom.
test('the black border around the screen in the video is cut off, so points do not shift', { timeout: 20000 }, async t => {
  const video = { width: 188, height: 418 }, screen = size.pixels, bright = { border: 0 };
  const pixels = () => { const out = Buffer.alloc(video.width * video.height * 3, bright.border); for (let y = 0; y < screen.height; y++) for (let x = 0; x < screen.width; x++) out.fill(x >= screen.width - 9 && y >= screen.height - 9 ? 255 : 90, (y * video.width + x) * 3, (y * video.width + x + 1) * 3); return out; };
  const p = phone();
  p.shots.decode = async () => ({ pixels: pixels(), ...video });
  t.after(() => p.screens.closeAll());
  await p.shots.start(target, { measure });
  const shot = await p.shots.capture(target.id, { measure });
  const { data, info } = await sharp(shot.png).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [screen.width, screen.height]);
  assert.equal(data.at(-1), 255, 'the corner of the screen is not the corner of the picture');
  // Bright content at the edge bleeds into the border when it is compressed (seen on a scrolling list).
  const clean = p.shots.decode;
  p.shots.decode = async () => { const picture = await clean(); for (let y = 0; y < screen.height; y += 3) picture.pixels.fill(120, (y * video.width + screen.width) * 3, (y * video.width + screen.width + 2) * 3); return picture; };
  assert.ok((await p.shots.capture(target.id, { measure })).png, 'bleeding at the edge sent the screenshot to the service');
  const bled = phone();
  bled.shots.decode = p.shots.decode;
  t.after(() => bled.screens.closeAll());
  await bled.shots.start(target, { measure });
  // A border with a picture in it is no border: the two do not line up.
  bright.border = 200;
  const other = phone();
  other.shots.decode = p.shots.decode;
  t.after(() => other.screens.closeAll());
  await assert.rejects(other.shots.start(target, { measure }), /does not match/);
});

test('the same screen encoded twice compares equal, and a small change does not', async () => {
  const base = sharp({ create: { width: 120, height: 200, channels: 3, background: '#ffffff' } });
  const png = await base.png().toBuffer();
  const noisy = await sharp(await base.raw().toBuffer().then(raw => raw.map((value, i) => value - i % 7)), { raw: { width: 120, height: 200, channels: 3 } }).png().toBuffer();
  const digit = await sharp(png).composite([{ input: { create: { width: 2, height: 6, channels: 3, background: '#000000' } }, left: 50, top: 50 }]).png().toBuffer();
  const row = await sharp(png).composite([{ input: { create: { width: 120, height: 20, channels: 3, background: '#dddddd' } }, left: 0, top: 40 }]).png().toBuffer();
  assert.equal(await sameScreen(png, noisy), true);
  assert.equal(await sameScreen(png, digit), false);
  assert.equal(await sameScreen(png, row), false);
});

// The whole path: the tool, the helper's socket, ffmpeg, and take_screenshot.
test('set_screenshot_mode moves take_screenshot to the video and back', { timeout: 40000 }, async t => {
  const requests = [];
  let stream, seq = 0, elements = [];
  let system = await sharp({ create: { width: 180, height: 390, channels: 3, background: '#123456' } }).png().toBuffer();
  const record = frame => {
    const config = frame.config ?? Buffer.alloc(0), out = Buffer.alloc(23);
    out.writeUInt32BE(19 + config.length + frame.data.length, 0);
    out[4] = 1 | 2 | (seq === 0 ? 4 : 0); out.writeBigUInt64BE(BigInt(++seq), 5); out.writeUInt16BE(config.length, 21);
    return Buffer.concat([out, config, frame.data]);
  };
  const remote = await listenAsRemoteHelper(t, socket => {
    socket.on('error', () => {});
    socket.write(JSON.stringify({ pid: process.pid }) + '\n');
    socket.once('data', async line => {
      const request = JSON.parse(line.toString());
      requests.push(request.op);
      const reply = value => socket.write(JSON.stringify(value) + '\n');
      if (request.op === 'media_subscribe') { stream = socket; reply({ subscribed: true, codec: 'hevc', width: 180, height: 390, status: true }); socket.write(record(keys[0])); }
      else if (request.op === 'media_keyframe') { reply({ requested: true, subscribers: 1 }); setTimeout(() => { stream.write(record(keys[0])); }, 20); }
      else if (request.op === 'screenshot') { await writeFile(request.path, system); reply({ saved: true }); }
      else if (request.op === 'device_info') reply({ scale: 3, properties: {} });
      else if (request.op === 'tap') reply({ sent: true });
      else reply({ elements });
    });
  });
  const session = new Session(new Coordination());
  const device = { id: 'shots-remote', name: 'shots', kind: 'physical', remote };
  const ctx = new DeviceContext(session, device.id);
  ctx.inventory = async () => [device];
  ctx.ocr = async () => [];
  const call = (name, args = {}) => work.run({ signal: new AbortController().signal, timings: [] }, () => ctx.dispatch(name, args));
  const textOf = result => result.content.map(c => c.text ?? '').join('\n');
  t.after(() => streamScreenshots.stop(device.id));

  assert.match(textOf(await call('take_screenshot')), /developer screenshot service/);
  const on = JSON.parse(textOf(await call('set_screenshot_mode', { mode: 'video', minutes: 5 })));
  assert.equal(on.mode, 'video');
  assert.ok(Math.abs(Date.parse(on.ends_at) - Date.now() - 300000) < 10000);
  const before = requests.filter(op => op === 'screenshot').length;
  const shot = await call('take_screenshot');
  assert.match(textOf(shot), /live screen video/);
  assert.match(textOf(shot), /Screen: 60 × 130 points/);
  // The picture is the phone's key frame, in the right colours.
  const decoded = await decodeKeyFrame(keys[0]);
  assert.deepEqual([decoded.width, decoded.height], [180, 390]);
  const expected = await sharp(decoded.pixels, { raw: { width: 180, height: 390, channels: 3 } }).resize(60, 130).png().toBuffer();
  assert.equal(await sameScreen(ctx.frame.data, expected), true);
  // The same screen again keeps its revision, so refs stay valid.
  const revision = session.coordinator.revision(device.id);
  await call('take_screenshot');
  assert.equal(session.coordinator.revision(device.id), revision);
  // After an input the picture is a later one, asked for once the app had time to react.
  await call('tap', { x: 30, y: 60, verify: false });
  const tapped = performance.now();
  await call('take_screenshot');
  assert.ok(performance.now() - tapped > 500);
  assert.equal(requests.filter(op => op === 'screenshot').length, before, 'a screenshot went to the screenshot service');
  // The app turns and the video does not: a caller that only takes screenshots still gets the turned screen.
  const turned = await sharp({ create: { width: 390, height: 180, channels: 3, background: '#123456' } }).png().toBuffer();
  system = turned;
  elements = [{ role: 'Application', frame: { x: 0, y: 0, width: 130, height: 60 } }];
  assert.match(textOf(await call('take_screenshot')), /Screen: 130 × 60 points/);
  const off = JSON.parse(textOf(await call('set_screenshot_mode', { mode: 'system' })));
  assert.deepEqual(off, { was_on: true, mode: 'system' });
  assert.match(textOf(await call('take_screenshot')), /developer screenshot service/);
  await until(() => stream.destroyed);
});
