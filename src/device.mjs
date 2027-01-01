import { remoteDevices, nativeRequest, disconnectRemote } from './remote.mjs';
import { pairingJobs, describe as describeJob, view as jobView } from './pairing/jobs.mjs';
import { unregisterRemote } from './pairing/registry.mjs';
import { hasPasscode, removePasscode, noPasscodeMessage } from './passcodes.mjs';
import { execute, checkWork, deadline, pause, phase, signal, stopped, stoppingReason, timingCount, timingsSince, work } from './work.mjs';
import { Coordination, managementTools } from './coordination.mjs';
import { runBatch } from './batch.mjs';
import { runCode } from './run-code.mjs';
import { flagOn } from './element-flags.mjs';
import { mkdir, readFile, writeFile, unlink, stat } from 'node:fs/promises';
import { join, extname, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { stateDir, idevice, pokiNative, ocrBinary, noUsbDevice, noUsbmuxd } from './config.mjs';
import { definitions, stepSchema, sessionTools, approvedTools, hostGated, pairingTools, screenTools, passcodeTools } from './tools.mjs';
import { runScreenTool } from './stream/tools.mjs';
import { runPasscodeTool } from './passcode-tools.mjs';
import { screens } from './stream/hub.mjs';
import { streamScreenshots, sameScreen } from './stream/screenshots.mjs';
import { platformTool, inventorySimulators, simulatorModels, readSettings, closePlatform } from './platform.mjs';
import { interaction, promptWarning, readScreen, describeScreen, screenChanged, whatMoved, backControl, justReadMs, confirmAfterMs, launchWithinMs, launchPollMs } from './interaction.mjs';
import { approvalMode, approvalNames, approvalRecord, askApproval, currentApproval } from './approval.mjs';
import { simulatorRequest } from './simulator.mjs';
import { prepareRecordingInput, resumeRecordings } from './recording.mjs';
import { updateNotice } from './update-check.mjs';
import * as cua from './cua.mjs';
import { leavesUnnamedBand, textOutside } from './ocr-supplement.mjs';
import { version, buildInfo, requireCurrentCode } from './build-info.mjs';

export const text = value => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });
// A result that a view reads as structuredContent: a readable line first, for hosts without MCP Apps,
// then the same data as JSON for the model.
const structured = (value, lead) => ({ content: [...(lead ? [{ type: 'text', text: lead }] : []), { type: 'text', text: JSON.stringify(value, null, 2) }], structuredContent: value });
const usedSimulators = new Set();
const platformTools = new Set(['start_simulator', 'shut_down_simulator', 'start_recording', 'stop_recording', 'set_appearance', 'set_accessibility', 'list_apps', 'launch_app', 'terminate_app', 'install_app', 'uninstall_app', 'open_settings', 'open_url', 'build_and_run', 'set_location', 'clear_location', 'get_clipboard', 'set_clipboard', 'list_crashes', 'get_crash', 'download_app_container']);

// A simulator reads its screen in about 0.2 s, so five seconds covers the two reads that call a screen
// still. A phone over a network tunnel can take two seconds or more per read, so its budget follows
// the reads it has just measured, up to a cap.
const springBoardId = 'com.apple.springboard', springBoardExecutable = /(?:^|\/)SpringBoard(?:\.app\/SpringBoard)?$/;
const settleMs = 600, readbackMs = 5000, maxReadbackMs = 12000;
const reportsScreen = new Set(['tap', 'double_tap', 'long_press', 'tap_text', 'swipe', 'drag', 'scroll', 'pinch', 'touch_path', 'draw_strokes', 'type_text', 'fill', 'press_key', 'press_button', 'go_back', 'handle_alert', 'system_gesture', 'enter_passcode']);
// These exist to act on a control, so the reply says when nothing was seen to change after one.
const touchesControl = new Set(['tap', 'double_tap', 'long_press', 'tap_text', 'go_back', 'handle_alert']);
// Touches aimed by coordinates. A run of them in a batch (selecting photos, paging a carousel) is
// written for one screen, so the steps between them are not held back to read it.
const geometricTouches = new Set(['tap', 'double_tap', 'long_press', 'swipe', 'drag', 'scroll', 'pinch']);
const unchangedAdvice = 'The touch was sent, and no change was observed after it: accessibility reports the same elements, text, values, state (selected, enabled, focused) and positions. That is not proof it failed: its effect may be one accessibility does not report, such as a redrawn image or canvas, or may not have appeared yet. Nothing else was done. If a change was expected, check that the target is not covered or still loading before sending it again.';
// go_back never taps the back button by itself, so the reply names it and what to check first.
const backUnchangedAdvice = control => `The screen edge was swiped, and no change was observed after it: this page may not support the back gesture (a sheet, a full-screen player, or an app that turns it off). Nothing was tapped. ${control
  ? `A back control${control.label ? ` labelled ${JSON.stringify(control.label)}` : ''} is at x ${Math.round(control.x)}, y ${Math.round(control.y)}. Take a screenshot first: if a notification banner covers that place, wait until it is gone, because a tap there would open the notification. Then tap the control.`
  : 'Look at the screen for a control that closes this page, such as Close, Cancel or Done. If a notification banner covers it, wait until the banner is gone before tapping.'}`;
const onScreen = ({ width, height }) => element => {
  const box = element.frame ?? element;
  return box.x < width && box.y < height && box.x + box.width > 0 && box.y + box.height > 0;
};

// "unknown" means the screen could not be compared, never that nothing happened. screen_change_verified and
// screen_changed are the earlier two-field form, kept for clients that read them.
export function screenChange(before, after) {
  if (before === undefined || after === undefined) return { screen_change: 'unknown', screen_change_verified: false };
  const changed = after !== before;
  return { screen_change: changed ? 'changed' : 'unchanged', screen_change_verified: true, screen_changed: changed };
}

// AX root/window frames offer an orientation check without an extra screenshot.
// Accept only near-screen-sized roots; app content and floating windows are not
// reliable evidence of screen geometry. Missing/ambiguous roots fail closed.
function axRootOrientation(elements, viewport) {
  if (!viewport || viewport.width <= 0 || viewport.height <= 0) return null;
  const near = (actual, expected) => Number.isFinite(actual) &&
    Math.abs(actual - expected) <= Math.max(8, expected * 0.25);
  let same = false, rotated = false;
  for (const element of elements) {
    if (!/^(?:XCUIElementType)?(?:Application|Window)$/i.test(element.role ?? element.type ?? '')) continue;
    const frame = element.frame ?? element;
    if (!frame || frame.x < -8 || frame.y < -8) continue;
    const match = near(frame.width, viewport.width) && near(frame.height, viewport.height);
    const swapped = near(frame.width, viewport.height) && near(frame.height, viewport.width);
    if (match && !swapped) same = true;
    if (swapped && !match) rotated = true;
  }
  return same === rotated ? null : rotated ? 'rotated' : 'same';
}

export function hidPoint(x, y, width, height) {
  if (![x,y,width,height].every(Number.isFinite) || width < 2 || height < 2 || x < 0 || y < 0 || x >= width || y >= height) throw new Error(`Coordinates must be inside the screen (${width} × ${height} points).`);
  return [Math.round(x / (width - 1) * 65535), Math.round(y / (height - 1) * 65535)];
}

const names = (device, query) => device.id === query || device.name.toLocaleLowerCase() === query.toLocaleLowerCase();

// What one session knows about one device: the last frame, elements and refs, screen size, the
// computer-use refs, read costs, and the input it left pressed. One per (session, device), so calls
// to two devices can run at once without sharing any of it. Cross-session invalidation goes through
// coordinator.revision(id).
export class DeviceContext {
  frame; size; seen; structureViewport; batchViewportVerified = false; elements = []; elementsAt = 0; lastInputAt = -Infinity; lastInputCompletedAt; inBatch = false;
  scales = new Map(); multiplePanels = new Map(); readCosts = new Map(); physicalInputs = new Map(); nextRef = 0;
  // id is undefined only for the context that creates a new simulator, which has no device yet.
  constructor(session = new Session(), id) {
    this.session = session; this.coordinator = session.coordinator; this.id = id;
    if (id !== undefined) session.contexts.set(id, this);
  }
  // Ends the phone's input session at once, where its helper would otherwise hold it for the next
  // call (native/bridge/src/remote.rs INPUT_MEDIA_HOLD): when the session's work on the device ends
  // (cleanup) and before a recording starts or resumes (recording.mjs).
  async releaseInputs(onlyDevices) {
    const targets = [...this.physicalInputs.values()].filter(target => !onlyDevices || onlyDevices.has(target.id));
    for (const target of targets) this.physicalInputs.delete(target.id);
    if (!targets.length) return;
    await phase('input_release', () => Promise.allSettled(
      targets.map(target => work.run({ signal: AbortSignal.timeout(3000), timings: [] }, () => nativeRequest(target, { op: 'release_input' })))
    ));
  }
  async run(file, args, timeout = 45000, input) {
    const result = await execute(file, args, { timeout, input });
    return { stdout: result.stdout.trimEnd(), stderr: result.stderr.trimEnd() };
  }
  async cleanup(onlyDevices) {
    const result = await closePlatform(this, onlyDevices);
    await this.releaseInputs(onlyDevices);
    if (!onlyDevices || onlyDevices.has(this.frame?.device) || onlyDevices.has(this.structureViewport?.device)) { this.frame = undefined; this.elements = []; this.structureViewport = undefined; }
    return result;
  }
  close() { return this.session.close(); }
  // A tool call to this device through its session, with this device filled in where the tool takes one.
  call(name, args = {}, requestSignal, requestId) {
    const takes = definitions.find(d => d[0] === name)?.[2].shape;
    const routed = name === 'run_code' ? { devices: [this.id], ...args } : takes?.device && args.device === undefined ? { device: this.id, ...args } : args;
    return this.session.call(name, routed, requestSignal, requestId);
  }
  ownBackground(id, type) { this.session.ownBackground(id, type); }
  unownBackground(id, type) { this.session.unownBackground(id, type); }
  access(target) { this.coordinator.access(this.session, target); }
  changed(target) { this.coordinator.changed(target.id); this.elements = []; this.elementsAt = 0; this.frame = undefined; this.seen = undefined; this.structureViewport = undefined; }
  inventory(all = false) { return this.session.inventory(all); }
  async target(boot = true) {
    checkWork();
    if (this.resolved) { this.access(this.resolved); return this.resolved; }
    if (this.id === undefined) throw new Error('This call names no device.');
    const target = (await this.inventory(true)).find(device => device.id === this.id);
    if (!target) throw new Error(`Device ${this.id} is not connected. Use list_devices to see the devices available now.`);
    this.access(target); this.resolved = target;
    if (target.kind === 'simulator') {
      usedSimulators.add(target.id);
      if (boot && target.state !== 'Booted') {
        await platformTool(this, 'start_simulator', { simulator: target.id });
        target.state = 'Booted';
      }
    }
    return target;
  }
  async device() { return (await this.target()).id; }
  async native(args, expected, timeout = 45000) {
    const target = await this.target();
    if (target.kind !== 'physical') throw new Error('This native command requires a physical device.');
    if (target.remote) throw new Error('This operation is unavailable over RemotePairing. Remove this device from remote-devices.json and reconnect it over USB.');
    const result = await this.run(idevice, ['--udid', target.id, ...args], timeout);
    if (expected && !expected.test(result.stdout + '\n' + result.stderr)) throw new Error(`Device service did not confirm the action: ${(result.stderr || result.stdout).slice(-3000)}`);
    return result;
  }
  async bridge(request) {
    const target = await this.target();
    if (target.kind === 'simulator') return simulatorRequest(target.id, request);
    const command = request.op === 'ax' ? { op: 'ax_tree', include_offscreen: request.include_offscreen ?? false, ...(request.wait_ms ? { wait_ms: Math.round(request.wait_ms) } : {}) } : request;
    const result = await nativeRequest(target, command);
    if (request.op === 'ax' && streamScreenshots.active(target.id) && Array.isArray(result.elements)) {
      const { width, height } = streamScreenshots.size(target.id);
      const turned = axRootOrientation(result.elements, { width: Math.min(width, height), height: Math.max(width, height) });
      streamScreenshots.noteOrientation(target.id, turned === null ? undefined : turned === 'rotated');
    }
    if (request.op === 'ax') return { ...result, foreground: result.foreground_app, elements: result.elements?.map(e => ({ ...e, type: e.type ?? e.role })) };
    return result;
  }
  async scale(target) {
    if (this.scales.has(target.id)) return this.scales.get(target.id);
    let scale;
    if (target.remote) {
      scale = (await nativeRequest(target, { op: 'device_info' })).scale;
    } else if (target.kind === 'physical') {
      const result = await this.native(['lockdown', '--domain', 'com.apple.mobile.iTunes', 'get', 'ScreenScaleFactor']);
      scale = Number(result.stdout);
    } else {
      const info = await this.bridge({ op: 'info' });
      scale = info.scale;
    }
    if (!Number.isFinite(scale) || scale <= 0 || scale > 5) throw new Error('Could not read the screen scale. Refusing to guess touch coordinates.');
    this.scales.set(target.id, scale); return scale;
  }
  // Whether the phone has a second built-in panel. Only then must a screenshot name the panel, which the helper does.
  // Every other phone, and one whose helper cannot say, keeps the screenshot command used before.
  async panels(target) {
    if (this.multiplePanels.has(target.id)) return this.multiplePanels.get(target.id);
    let multiple;
    try { multiple = (await nativeRequest(target, { op: 'panels' })).multiple; }
    catch (error) { if (stopped(error)) throw error; }
    // No answer is not remembered, so a phone that could not be asked yet is asked again.
    if (typeof multiple !== 'boolean') return false;
    this.multiplePanels.set(target.id, multiple); return multiple;
  }
  capture() { return phase('screen_capture', () => this.captureFrame()); }
  async captureFrame() {
    checkWork();
    const target = await this.target();
    const video = streamScreenshots.active(target.id);
    // A system screenshot takes long enough for the app to react to the last input; a video picture
    // does not, and the picture itself reaches this computer a moment late.
    if (video) await this.settle();
    const started = new Date().toISOString();
    const streamed = video ? await streamScreenshots.capture(target.id, { measure: () => this.systemScreenshot(target), orient: () => this.bridge({ op: 'ax', wait_ms: 2000 }), signal: signal() }) : undefined;
    const shot = streamed?.png ? { original: streamed.png, width: streamed.width, height: streamed.height, scale: await this.scale(target) } : streamed?.frame ?? await this.systemScreenshot(target);
    const note = streamed?.fallback ?? streamScreenshots.takeNotice(target.id);
    const { original, width, height, scale } = shot;
    const data = await sharp(original).resize(width, height, { fit: 'fill' }).png().toBuffer();
    const scene = video ? this.coordinator.scenes.get(target.id) : undefined;
    const same = Boolean(scene) && await sameScreen(scene, data) && this.coordinator.scenes.get(target.id) === scene;
    this.coordinator.observeFrame(target.id, data, same);
    if (this.frame?.revision !== this.coordinator.revision(target.id) || this.frame?.device !== target.id || this.frame?.width !== width || this.frame?.height !== height || !(same || this.frame.data.equals(data))) { this.elements=[]; this.elementsAt=0; }
    checkWork();
    this.frame = { id: randomUUID(), device: target.id, revision: this.coordinator.revision(target.id), width, height, scale, data, original, at: Date.now(), capture_started_at: started, capture_completed_at: new Date().toISOString(),
      ...(video || note ? { capture: { source: streamed?.png ? 'video' : 'system', ...(note ? { note } : {}) } } : {}) };
    this.structureViewport = undefined;
    this.size = { device: target.id, width, height };
    return this.frame;
  }
  // One picture from the device's screenshot service (simctl on a simulator), with its size in points.
  async systemScreenshot(target) {
    const cache = join(stateDir, 'frames');
    await mkdir(cache, { recursive: true, mode: 0o700 });
    const path = join(cache, `${randomUUID()}.png`);
    try {
      // Unmasked, the area around the Dynamic Island differs between frames of a still screen, which would expire refs.
      if (target.kind === 'simulator') await this.run('xcrun', ['simctl', 'io', target.id, 'screenshot', '--type=png', '--mask=black', path]);
      else if (target.remote || await this.panels(target)) await nativeRequest(target, { op: 'screenshot', path });
      else await this.native(['screenshot', path], /Screenshot saved to:/);
      const original = await readFile(path), meta = await sharp(original).metadata();
      const scale = await this.scale(target);
      const width = Math.round(meta.width / scale), height = Math.round(meta.height / scale);
      return { original, width, height, scale, pixels: { width: meta.width, height: meta.height } };
    } finally { await unlink(path).catch(() => {}); }
  }
  async viewport() {
    const target = await this.target();
    if (this.frame && this.frame.revision !== this.coordinator.revision(target.id)) { this.frame = undefined; this.elements = []; }
    if (!this.frame || this.frame.device !== target.id) {
      // An AX-only post-action read can reuse a freshly measured viewport;
      // it never masquerades as a captured frame. Known input or capture
      // invalidates this binding; old refs still expire after 30 seconds.
      const bound = this.structureViewport;
      if (bound?.rootVerified === true && bound.device === target.id &&
          bound.revision === this.coordinator.revision(target.id) &&
          this.size?.device === target.id && this.size.width === bound.width && this.size.height === bound.height &&
          this.elements.length && Date.now() - this.elementsAt <= 30000) return this.size;
      return this.capture();
    }
    return this.frame;
  }
  async ocr(frame) {
    checkWork();
    return frame.ocr ??= phase('ocr', () => this.readOCR(frame));
  }
  async readOCR(frame) {
    if (this.ocrUnavailable) throw new Error(this.ocrUnavailable);
    const file = join(stateDir, 'frames', `${randomUUID()}-ocr.png`);
    const binary = ocrBinary;
    try {
      await writeFile(file, frame.data, { mode: 0o600 });
      const { stdout } = await this.run(binary, [file]);
      return JSON.parse(stdout).map(e => ({ ...e, label: e.text, type: 'StaticText', frame: { x:e.x,y:e.y,width:e.width,height:e.height } }));
    } catch (error) {
      // A caller's deadline is not a broken recognizer; it must not be remembered as one.
      if (stopped(error)) throw error;
      // The recognizer is a host binary (Vision on macOS, tesseract on Linux). Only the binary being
      // absent is permanent: a run that failed once - a frame it could not decode, a crashed Vision
      // process - must not switch recognition off for the rest of the daemon's life.
      const absent = error.code === 'ENOENT' || error.code === 'EACCES' || /\b(ENOENT|EACCES)\b/.test(error.message ?? '');
      const message = absent
        ? `Screen text recognition is unavailable on this host: ${binary} is missing or not executable. Only the accessibility tree can be read here.`
        : `Screen text recognition failed on this frame: ${error.message}`;
      if (absent) this.ocrUnavailable = message;
      throw new Error(message);
    } finally { await unlink(file).catch(() => {}); }
  }
  async recognize(args = {}, existingFrame) {
    checkWork();
    const frame = existingFrame ?? await this.capture();
    let elements, source, foreground, nativeError;
    if (args.source !== 'ocr') {
      try {
        const tree = await phase('accessibility', () => this.bridge({ op: 'ax', include_offscreen: args.include_offscreen ?? false }));
        if (!Array.isArray(tree.elements) || !tree.elements.length) throw new Error('No accessibility elements returned');
        elements = tree.elements; source = 'accessibility'; foreground = tree.foreground;
      } catch (error) { if (stopped(error)) throw error; nativeError = error.message; if (args.source === 'accessibility' || args.source === 'ax') throw error; }
    }
    if (!elements) {
      elements = await this.ocr(frame);
      source = 'ocr';
    } else if (args.source !== 'accessibility' && args.source !== 'ax' && leavesUnnamedBand(elements.filter(onScreen(frame)), frame)) {
      // Without the recognizer the accessibility answer stands.
      try { elements = [...elements, ...textOutside(await this.ocr(frame), elements, frame)]; }
      catch (error) { if (stopped(error)) throw error; }
    }
    if (!args.include_offscreen) elements = elements.filter(onScreen(frame));
    const count = elements.length;
    this.elements = elements.slice(0, args.max_elements ?? 400).map(e => ({ ...e, ref:`e${++this.nextRef}` }));
    this.elementsAt = Date.now();
    frame.structure_completed_at = new Date().toISOString();
    frame.source = source;
    const observation = this.observation(frame);
    return { observation, source, width: frame.width, height: frame.height, units: 'points', foreground, elements: this.elements, total: count, truncated: count > this.elements.length, ...(source === 'ocr' && nativeError ? { fallback_reason: nativeError } : {}) };
  }
  // A read this call has taken with no input since still shows the screen, so an interaction that
  // reads before its input reuses it rather than reading again. Input from anywhere (another session,
  // the screen panel) moves the device's revision. settled: the read also began once the last input
  // had had settleMs to take effect.
  currentRead(target, { settled = false } = {}) {
    const seen = this.seen;
    if (seen?.device !== target.id || seen.revision !== this.coordinator.revision(target.id)) return undefined;
    if (!(seen.startedAt >= this.callStartedAt) || seen.startedAt < this.lastInputAt + (settled ? settleMs : 0)) return undefined;
    return seen;
  }
  // One accessibility read and no screenshot, so polling costs one native request per attempt.
  // current: a read of this call with no input since will do (currentRead); polling never asks for it.
  async structure(maxAge = 0, { current = false, settled = false } = {}) {
    const target = await this.target();
    if (current && this.currentRead(target, { settled })) return this.seen;
    if (this.seen?.device === target.id && performance.now() - this.seen.at <= maxAge) return this.seen;
    const started = performance.now(), observedAt = new Date().toISOString(), timings = timingCount();
    const tree = await phase('accessibility', () => this.bridge({ op: 'ax', include_offscreen: false }));
    return this.adoptTree(target, tree, { started, observedAt, timings });
  }
  // Records an accessibility tree read at `started` as the latest read of the screen.
  async adoptTree(target, tree, { started, observedAt, timings }) {
    this.readCosts.set(target.id, performance.now() - started);
    const served = timingsSince(timings).findLast(entry => typeof entry.ax === 'string')?.ax;
    if (tree.foreground?.pid) this.lastForeground = { device: target.id, pid: tree.foreground.pid };
    if (tree.foreground && !tree.foreground.bundle_id && this.springBoard?.device === target.id && tree.foreground.pid === this.springBoard.pid)
      tree.foreground = { ...tree.foreground, bundle_id: springBoardId, name: 'SpringBoard' };
    const rawElements = tree.elements ?? [];
    const previousSize = this.size?.device === target.id ? this.size : undefined;
    // Rotation may occur externally between inputs. A verified AX root is
    // checked before filtering or converting any coordinates.
    if (axRootOrientation(rawElements, previousSize) === 'rotated') {
      this.structureViewport = undefined; this.elements = []; this.elementsAt = 0; this.frame = undefined;
      await this.capture();
    }
    const viewport = this.size?.device === target.id ? this.size : await this.capture();
    const rootVerified = axRootOrientation(rawElements, viewport) === 'same';
    if (!rootVerified) this.structureViewport = undefined;
    const elements = rawElements.filter(onScreen(viewport));
    // Preserve upstream foreground-based identity, including PID-only roots.
    const front = [tree.foreground?.pid ?? null, tree.foreground?.bundle_id ?? null];
    const signature = JSON.stringify([front, ...elements.map(e => {
      const box = e.frame ?? e;
      return [e.type ?? e.role, e.label, e.text, e.value, e.focused, Boolean(e.selected), flagOn(e.enabled), box.x, box.y, box.width, box.height];
    })]);
    return this.seen = {
      device: target.id, revision: this.coordinator.revision(target.id), foreground: tree.foreground,
      elements, signature, rootVerified, at: performance.now(), startedAt: started, observedAt,
      structure_started_at: observedAt, structure_completed_at: new Date().toISOString(),
      ...(served ? { served } : {}),
    };
  }
  // A simulator's size only changes when it rotates. A physical device maps touches through its
  // current orientation, so it keeps taking a fresh frame.
  async screenSize() {
    const target = await this.target();
    if (target.kind === 'simulator' && this.size?.device === target.id) return this.size;
    // A batch may retain only a viewport that was captured or validated
    // during THIS batch, not one inherited from a previous AX-only action.
    if (this.inBatch && this.batchViewportVerified && this.size?.device === target.id) return this.size;
    const result = await this.viewport();
    if (this.inBatch) this.batchViewportVerified = true;
    return result;
  }
  // Reading the result back saves the caller a round trip to look. The action has already happened,
  // so a failed read only loses the report; a stop request still surfaces as a stop.
  readCost() { return this.readCosts.get(this.resolved?.id) ?? 0; }
  // Within a batch, a read is as fresh as the time another would take to arrive.
  reuseMs() { return Math.max(justReadMs, this.readCost()); }
  // A batch compares a touch with the screen before it only when that can hold back a later step:
  // with stop_on_error off nothing is held back, and a next step aimed by coordinates is written
  // for the same screen. The batch still ends with one read of the screen.
  // go_back is always for another screen, and its swipe does nothing on some pages, so coordinates
  // after it are held back too.
  checksStep(name) {
    if (!this.inBatch) return true;
    const { next, stopOnError } = this.batchStep ?? {};
    return stopOnError !== false && (name === 'go_back' || !geometricTouches.has(next?.tool));
  }
  observationBudget(target) {
    const cost = this.readCosts.get(target.id);
    if (target.kind === 'simulator' || cost === undefined) return readbackMs;
    return Math.min(maxReadbackMs, Math.max(readbackMs, 3 * cost + settleMs));
  }
  // How long an "unchanged" waits for a lagging screen before it is believed (see confirmUnchanged).
  confirmation() { return this.expectsForeground ? { intervalMs: launchPollMs, withinMs: launchWithinMs } : { intervalMs: confirmAfterMs, withinMs: confirmAfterMs }; }
  confirmationBudget(before) { return before === undefined ? 0 : this.confirmation().withinMs + this.readCost() + 100; }
  async readback(before, options = {}) {
    try {
      const target = await this.target();
      const confirmation = this.confirmation();
      const { signature, screen, structuredObservation } = await deadline(
        this.observationBudget(target) + this.confirmationBudget(before) + (options.structured ? 3000 : 0),
        () => readScreen(this, { ...options, before, confirmation }));
      const reusable = structuredObservation && this.lastInputCompletedAt;
      const receiptId = reusable ? randomUUID() : undefined;
      return { screen, ...screenChange(before, signature),
        ...(reusable ? { receipt_id: receiptId, input_completed_at: this.lastInputCompletedAt,
          post_action_observation: { version: 1, action_receipt_id: receiptId, ...structuredObservation } } : {}) };
    } catch (error) {
      try { checkWork(); } catch (stop) { return { stopped: true, stop_reason: stoppingReason(stop) }; }
      // Input clears the last read, so one left now was taken after the action: report it rather than nothing.
      const seen = this.seen && this.seen.device === this.resolved?.id && this.seen.elements.length ? this.seen : undefined;
      if (!seen) return { ...screenChange(), screen: { unavailable: error.message } };
      // One read that differs settles a change; a matching one needed a second read to confirm it.
      return { ...screenChange(before, before !== undefined && seen.signature !== before ? seen.signature : undefined), screen: { ...describeScreen(seen), ...(seen.startedAt < this.lastInputAt ? { stale: true } : {}), partial: true, reason: `${error.message}: the screen may still have been changing; this is the last complete read.` } };
    }
  }
  // The action does not depend on this read, so a slow read only costs the comparison.
  async readBefore(maxAge) {
    try { return await deadline(readbackMs, () => this.structure(maxAge)); } catch { checkWork(); }
  }
  // A batch step reports only whether its touch changed the screen; the batch ends with the screen itself.
  async changedSince(before) {
    try {
      const changed = await deadline(this.observationBudget(await this.target()) + this.confirmationBudget(before), () => screenChanged(this, before, this.confirmation()));
      return changed === undefined ? screenChange() : { screen_change: changed ? 'changed' : 'unchanged', screen_change_verified: true, screen_changed: changed };
    } catch {
      try { checkWork(); } catch (stop) { return { stopped: true, stop_reason: stoppingReason(stop) }; }
      return screenChange();
    }
  }
  // Lets the app react to the last input, so a read shows the new page rather than the old one.
  async settle() {
    const remaining = this.lastInputAt + settleMs - performance.now();
    if (remaining > 0) await pause(remaining);
  }
  observation(frame = this.frame) {
    return { id: frame.id, device: frame.device, width: frame.width, height: frame.height, units: 'points', capture_started_at: frame.capture_started_at, capture_completed_at: frame.capture_completed_at, structure_completed_at: frame.structure_completed_at, structure_source: frame.source ?? null, ...(frame.capture ? { capture_source: frame.capture.source, ...(frame.capture.note ? { capture_note: frame.capture.note } : {}) } : {}), atomic: false, revision: frame.revision };
  }
  observationFromStructure(seen, frame) {
    const size = this.size;
    const revision = this.coordinator.revision(seen.device);
    // The first post-input screenshot may advance the revision because it
    // differs from the old pre-input picture. This is not a second input.
    if (!size || size.device !== seen.device ||
        (frame ? frame.revision !== revision || (frame.revision !== seen.revision && frame.revision !== seen.revision + 1)
          : seen.revision !== revision)) return null;
    return { id: randomUUID(), device: seen.device, revision,
      width: size.width, height: size.height, units: 'points', atomic: false,
      structure_source: 'accessibility',
      structure_started_at: seen.structure_started_at, structure_completed_at: seen.structure_completed_at,
      ...(frame ? { capture_started_at: frame.capture_started_at,
        capture_completed_at: frame.capture_completed_at } : {}),
    };
  }
  async input(request) {
    const target = await this.target();
    const frame = 'x' in request || 'x1' in request || request.op === 'pinch' || request.op === 'draw_strokes' ? await this.screenSize() : undefined;
    const command = { ...request };
    if ('x' in command) {
      const p = hidPoint(command.x, command.y, frame.width, frame.height);
      if (target.kind === 'physical') { command.x = p[0]; command.y = p[1]; }
    }
    if ('x1' in command) {
      const a = hidPoint(command.x1, command.y1, frame.width, frame.height), b = hidPoint(command.x2, command.y2, frame.width, frame.height);
      if (target.kind === 'physical') [command.x1,command.y1,command.x2,command.y2] = [...a,...b];
    }
    if (command.op === 'draw_strokes') command.strokes = command.strokes.map(points => points.map(({ x, y, time_ms }) => {
      const p = hidPoint(x, y, frame.width, frame.height);
      return target.kind === 'physical' ? { x: p[0], y: p[1], time_ms } : { x, y, time_ms };
    }));
    if (command.op === 'pinch' && target.kind === 'physical') {
      command.start_distance *= 65535 / (frame.width - 1); command.end_distance *= 65535 / (frame.width - 1);
    }
    await phase('recording_recovery', () => prepareRecordingInput(this, target));
    // The last screen read before the first input of a call is the one its effect is measured against.
    if (this.seen?.device === target.id) this.beforeInput ??= this.seen;
    this.changed(target);
    let result;
    try { result = await phase('input', () => this.bridge(command)); }
    catch (error) { result = { outcome: 'unknown', error: error.message, stopped: Boolean(stopped(error)), stop_reason: stopped(error) ? stoppingReason(error) : 'unknown', instruction: 'Input may have been delivered. Inspect the screen before retrying.', isError: true }; }
    if (target.kind === 'physical' && result.outcome !== 'not_sent' && result.sent !== false) this.physicalInputs.set(target.id, target);
    if (result.reason === 'display_service_missing') result = { ...result, instruction: `No input was sent. This iPhone does not provide com.apple.coredevice.displayservice, which touch and text input need. Screenshots and accessibility work without it, so they do not show whether input is available. Run node bin/prepare-device.mjs ${target.id} from the Poki checkout to install a developer disk image that provides it. See docs/physical-iphone.md#touch-and-text-input-fail.` };
    this.lastInputAt = performance.now();
    this.lastInputCompletedAt = new Date().toISOString();
    if (target.kind === 'physical') {
      try { await phase('recording_recovery', () => resumeRecordings(this, target)); }
      catch (error) { result = { ...result, recording: { resumed: false, error: error.message }, stopped: Boolean(stopped(error)), ...(stopped(error) ? { stop_reason: stoppingReason(error) } : {}) }; }
    }
    return result;
  }
  // Runs one tool on this device. The call was routed here by its device argument (or it is a step of
  // a batch on this device), so device itself is no longer an argument.
  // direct: the client called this tool itself (not a batch step or a run_code call), so in host
  // approval mode it was the one asked.
  async dispatch(name, original = {}, { direct = false } = {}) {
    if (pairingTools.has(name)) throw new Error('Call pairing tools directly, not from a batch or run_code.');
    if (screenTools.has(name)) throw new Error('The screen tools are for the screen view, not for a batch or run_code.');
    if (passcodeTools.has(name)) throw new Error('The passcode tools are for the passcode view: call save_passcode directly, not from a batch or run_code.');
    if (sessionTools.has(name)) return this.session.dispatchSession(name, original);
    const schema = stepSchema(name);
    // A tool acting on this device (a batch step or a run_code call included), not a lookup such as
    // list_devices, nor disconnect_device itself: it keeps a watching screen panel going and lets a
    // panel reopen after a disconnect.
    const acting = Boolean(schema) && this.id !== undefined && name !== 'disconnect_device';
    if (acting) this.coordinator.callStarted(this.id);
    if (!schema) throw new Error(`Unknown tool: ${name}`);
    const { device: _device, ...rest } = original;
    const args = schema.parse(name === 'start_simulator' && this.id !== undefined ? {} : rest);
    if (name === 'start_simulator' && this.id !== undefined) args.simulator = this.id;
    // Invalidate a previous call's AX-only viewport BEFORE dispatching any
    // tool. In particular CUA look/do and batch_commands bypass the default
    // input branch; without this they could reuse portrait size after rotation.
    // The default input branch may renew it only after its own fresh AX read.
    const previousViewport = this.structureViewport;
    this.structureViewport = undefined;
    const previousResolved = this.resolved;
    // Reads from here on are this call's (currentRead); a batch step is a call of its own.
    this.callStartedAt = performance.now();
    // Steps of one batch share a lookup, which runs a Python process and simctl each time.
    const sharesTarget = this.inBatch;
    if (!sharesTarget) this.resolved = undefined;
    try {
      checkWork();
      if (name !== 'poki_mcp_status' && name !== 'stop_recording') await requireCurrentCode();
      // Says on the result who let it run, so an agent can tell a gated call from an ordinary one.
      const mode = approvedTools.has(name) ? approvalMode() : undefined;
      // Refused before the device is even looked up. batch.mjs refuses these steps first; this is the
      // layer that holds for any other caller that is not a direct call.
      const refused = direct ? null : hostGated(name, mode);
      if (refused) return { isError: true, ...text({ executed: false, error: refused }), _meta: { stop_reason: 'error' } };
      if (approvedTools.has(name)) await this.target();
      const approval = mode === undefined ? undefined : approvalRecord(mode);
      if (mode === 'ask') {
        const size = name === 'set_clipboard' ? Buffer.byteLength(args.text) : 0;
        const does = {
          install_app: `It will install ${args.path ?? 'an app'}.`, uninstall_app: `It will uninstall ${args.bundle_id ?? 'an app'}.`,
          build_and_run: `It will build ${args.project_path ?? args.path ?? 'a project'} and run it.`, open_url: `It will open ${args.url}.`,
          download_app_container: `It will copy the data of ${args.bundle_id ?? 'an app'} to this computer.`, get_clipboard: 'It will read the clipboard and pass its contents to the agent.',
          set_clipboard: `It will replace the clipboard with ${size} bytes of text.`,
        }[name] ?? '';
        const refusal = await askApproval(name, await this.target(), does);
        if (refusal) return { isError: true, ...text({ executed: false, approval: refusal.status, error: refusal.message }), _meta: { stop_reason: refusal.stop } };
      }
      if (platformTools.has(name)) {
        const { _meta, ...result } = { ...await platformTool(this, name, args), ...(approval ? { approval } : {}) };
        if (name === 'start_simulator' && result.id) usedSimulators.add(result.id);
        return { ...text(result), ...(result.isError ? { isError: true } : {}), ...(_meta || result.stop_reason ? { _meta: { ..._meta, ...(result.stop_reason ? { stop_reason: result.stop_reason } : {}) } } : {}) };
      }
      switch (name) {
        case 'acquire_device': return text(await this.coordinator.acquire(this.session, await this.target(false), args.ttl_seconds ?? 120));
        case 'disconnect_device':
        case 'reconnect_device': {
          const target = await this.target();
          if (!target.remote) throw new Error('This device is not configured for RemotePairing.');
          this.changed(target);
          // A disconnect is meant to stay: its screen panels end first, or their subscription would
          // start a new helper and reconnect the phone (and its camera and microphone) at once.
          if (name === 'disconnect_device') screens.closeDevice(target.id);
          // Reconnecting on purpose lets a panel open the phone again without asking.
          else screens.disconnected.delete(target.id);
          return text(await nativeRequest(target, { op: name === 'disconnect_device' ? 'disconnect' : 'reconnect' }));
        }
        case 'get_device_info': {
          const target = await this.target(), frame = await this.capture();
          const info = { ...target, screen: { width: frame.width, height: frame.height, scale: frame.scale, units: 'points' } };
          if (target.remote) { Object.assign(info, (await nativeRequest(target, { op: 'device_info' })).properties); delete info.remote; }
          else if (target.kind === 'physical') for (const key of ['DeviceName', 'ProductType', 'ProductVersion']) {
            const result = await this.native(['lockdown', 'get', key]); info[key] = JSON.parse(result.stdout);
          }
          if (target.kind === 'physical') { info.name=info.DeviceName; info.model=info.ProductType; info.osVersion=info.ProductVersion; this.session.physicalNames.set(target.id,info.name); }
          info.engine=target.kind==='simulator'?'CoreSimulator':'CoreDevice'; info.mirror_status='screen capture available';
          if (args.include_settings && target.remote) throw new Error('Device settings inspection is unavailable over RemotePairing. Remove this device from remote-devices.json and reconnect it over USB.');
          if (args.include_settings) info.settings = await readSettings(target);
          return text(info);
        }
        case 'take_screenshot': {
          const frame = await this.capture();
          const width = Math.round(args.max_width ?? frame.width);
          const jpeg = await sharp(frame.data).resize({ width }).jpeg({ quality: 90 }).toBuffer();
          let prompt;
          try { prompt = { status:'checked', source:'ocr', warning:promptWarning(await this.ocr(frame)) }; }
          catch (error) { if (stopped(error)) throw error; prompt = { status:'unavailable', instruction:'Inspect the screenshot for system prompts before continuing.' }; }
          return { content: [...text({ observation: this.observation(frame) }).content, { type: 'text', text: `Screen: ${frame.width} × ${frame.height} points. Image width: ${width} pixels. Coordinates for tools are screen points. ${frame.capture?.source === 'video' ? 'Source: the live screen video, a picture made after this request.' : `Source: lossless device capture. Captured through the developer screenshot service; not saved to the device's Photos library.${frame.capture?.note ? ` ${frame.capture.note}` : ''}`}\nPrompt check: ${JSON.stringify(prompt)}` }, { type:'image',data:jpeg.toString('base64'),mimeType:'image/jpeg' }] };
        }
        case 'save_screenshot': {
          let path = args.path ?? join(homedir(), 'Pictures', 'Poki MCP');
          if (path.startsWith('~/')) path = join(homedir(),path.slice(2));
          if (!isAbsolute(path)) throw new Error('Screenshot path must be absolute.');
          const isDirectory = await stat(path).then(s=>s.isDirectory()).catch(()=>!extname(path));
          if (isDirectory) { const target=await this.target(); await mkdir(path,{recursive:true,mode:0o700}); path=join(path,`${target.name.replace(/[^\p{L}\p{N}._-]/gu,'_')}-${Date.now()}-${randomUUID().slice(0,8)}.png`); }
          const extension = extname(path).toLowerCase();
          if (!['.png','.jpg','.jpeg'].includes(extension)) throw new Error('Use a .png, .jpg or .jpeg path.');
          const frame = await this.capture();
          const data = extension === '.png' ? frame.original : await sharp(frame.original).jpeg({quality:95}).toBuffer();
          await writeFile(path,data,{flag:args.overwrite?'w':'wx',mode:0o600}); return text({path,bytes:data.length,...(frame.capture?{capture_source:frame.capture.source,...(frame.capture.note?{capture_note:frame.capture.note}:{})}:{})});
        }
        case 'set_screenshot_mode': {
          const target = await this.target();
          if (args.mode === 'system') return text({ was_on: streamScreenshots.stop(target.id), ...streamScreenshots.status(target.id) });
          if (target.kind !== 'physical' || target.wda) throw new Error('Video screenshots are available for iPhones reached by Poki\'s native helper only.');
          try { return text(await streamScreenshots.start(target, { minutes: args.minutes, measure: () => this.systemScreenshot(target), signal: signal() })); }
          catch (error) { if (stopped(error)) throw error; throw new Error(`Video screenshots were not turned on; screenshots keep coming from the screenshot service. ${error.message}`); }
        }
        case 'list_elements': return text(await this.recognize(args));
        case 'observe_device': {
          const result = await this.recognize(args), frame = this.frame;
          let prompt;
          try { prompt = { status: 'checked', source: 'ocr', warning: promptWarning(await this.ocr(frame)) }; }
          catch (error) { if (stopped(error)) throw error; prompt = { status: 'unavailable', instruction: args.include_image === false
            ? 'Prompt check unavailable. Take a screenshot and inspect it before continuing.'
            : 'Inspect the image for system prompts before continuing.' }; }
          // Capturing and prompt checking are unchanged; only the optional
          // response image attachment is skipped.
          return { content: [...text({ ...result, prompt }).content,
            ...(args.include_image === false ? [] : [{ type: 'image', data: frame.data.toString('base64'), mimeType: 'image/png' }])] };
        }
        case 'get_foreground_app': {
          const tree = await this.bridge({ op:'ax', include_offscreen:false });
          if (!tree.foreground?.bundle_id && !tree.foreground?.pid) throw new Error('The accessibility service did not identify a foreground app.');
          // Some accessibility roots carry only a pid; AppService names the app running as it.
          if (!tree.foreground.bundle_id && (await this.target()).kind === 'physical') {
            try {
              const app = await this.bridge({ op: 'app_for_pid', pid: tree.foreground.pid });
              if (app.bundle_id) return text({ ...tree.foreground, bundle_id: app.bundle_id, name: tree.foreground.name ?? app.name, bundle_id_source: 'app_service' });
              // SpringBoard is not an installed app, so AppService knows it only by its executable.
              if (springBoardExecutable.test(app.executable ?? '')) {
                this.springBoard = { device: (await this.target()).id, pid: tree.foreground.pid };
                return text({ ...tree.foreground, bundle_id: springBoardId, name: 'SpringBoard', bundle_id_source: 'executable' });
              }
            } catch (error) { if (stopped(error)) throw error; }
          }
          return text(tree.foreground);
        }
        case 'rotate': {
          const target = await this.target(); this.changed(target);
          this.size = undefined;
          if (target.kind === 'simulator') { const result = await this.bridge({op:'rotate',orientation:args.orientation}); this.frame=undefined; this.elements=[]; return text(result); }
          const expected = {portrait:'Portrait',portrait_upside_down:'PortraitUpsideDown',landscape_left:'LandscapeLeft',landscape_right:'LandscapeRight'}[args.orientation];
          for(let i=0;i<4;i++) {
            const result = await this.native(['rotate','left']);
            const orientation = result.stdout.match(/non_flat_orientation:\s*(\w+)/)?.[1];
            if (!orientation) throw new Error(result.stderr || 'No orientation response');
            if (orientation === expected) { this.frame=undefined; this.elements=[]; return text({orientation:args.orientation,device_report:result.stdout}); }
            if (/locked:\s*true/.test(result.stdout)) throw new Error('Device rotation is locked.');
          }
          throw new Error('The requested orientation was not reported by the device.');
        }
        // Without await, the finally below restores the device state while the first step is still looking up its device.
        case 'batch_commands': {
          this.batchViewportVerified = false;
          try { return await runBatch(this, args); }
          finally { this.batchViewportVerified = false; }
        }
        case 'look': return await cua.look(this, args);
        case 'do': return await cua.act(this, args);
        default: {
          // Without a saved passcode nothing is sent to the phone at all, not even the read before input.
          if (name === 'enter_passcode' && !await hasPasscode(this.id)) throw new Error(noPasscodeMessage);
          const verify = args.verify !== false;
          // A batch step that asks for verification (verify: true) is compared even when checksStep would skip it.
          const looks = verify && reportsScreen.has(name) && !this.inBatch, touches = verify && touchesControl.has(name) && (args.verify === true || this.checksStep(name));
          this.beforeInput = undefined; this.expectsForeground = false;
          // The AX-only binding is valid only when this same call has just
          // performed a fresh root-verified AX read. Unverified or first-step
          // batch gestures fall back to image capture for coordinate sizing.
          const before = looks || touches
            ? await this.readBefore(previousViewport ? 0 : this.inBatch ? this.reuseMs() : 0)
            : undefined;
          if (previousViewport && before?.rootVerified === true &&
              before.device === previousViewport.device &&
              before.revision === this.coordinator.revision(before.device) &&
              this.size?.device === before.device &&
              this.size.width === previousViewport.width && this.size.height === previousViewport.height &&
              this.elements.length && Date.now() - this.elementsAt <= 30000) {
            this.structureViewport = { ...previousViewport, revision: before.revision };
          }
          let result = await interaction(this,name,args);
          if(result===undefined) throw new Error(`No implementation for ${name}`);
          const delivered = result.sent === true && !result.isError && !result.stopped;
          // A target that had to be waited for is compared with the screen it was found on, not the one before the wait.
          const sentTo = this.beforeInput ?? before, signature = sentTo?.elements.length ? sentTo.signature : undefined;
          if (looks && delivered) result = { ...result, ...await this.readback(signature, { structured: args.return_observation === true, structuredVisual: args.post_action_ocr === true }) };
          else if (touches && delivered && signature !== undefined) result = { ...result, ...await this.changedSince(signature) };
          // Which list the scroll moved, from the reads on either side of it.
          if (name === 'scroll' && looks && delivered && sentTo?.elements.length && this.seen?.elements.length && this.seen.startedAt > this.lastInputAt) result = { ...result, moved: whatMoved(sentTo.elements, this.seen.elements) };
          // The input layers answer screen_change_verified false before anything is read, which means not looked at, not unchanged.
          if (result.screen_change === undefined && result.screen_change_verified === false && !this.inBatch) result = { ...result, screen_change: 'unknown' };
          if (!verify) result = { ...result, verified: false };
          const unchanged = touches && result.screen_change === 'unchanged' && !result.stopped;
          if (unchanged) result = { ...result, instruction: name === 'go_back' ? backUnchangedAdvice(backControl(sentTo.elements, this.size?.width ?? Infinity)) : unchangedAdvice };
          // The input layers always answer false here. Only a touch is compared inside a batch; the batch ends with the screen.
          if (this.inBatch && result.screen_change_verified === false) { const { screen_change_verified, ...rest } = result; result = rest; }
          // The user's answer is the result: a confirmed question is a success, and an unanswered one an ordinary failure for stop_on_error to decide.
          if (name === 'request_human_action') return { ...(result.completed ? {} : { isError: true, _meta: { stop_reason: 'error' } }), ...text(result) };
          if (result.stopped || result.isError) return { isError: true, ...text(result), _meta: { stop_reason: result.stop_reason ?? (result.stopped ? 'cancelled' : 'unknown') } };
          if (name === 'wait_for') return { content: [...text(result).content, { type: 'image', data: this.frame.data.toString('base64'), mimeType: 'image/png' }] };
          return { ...text(result), ...(unchanged || result.screen_change ? { _meta: { ...(unchanged ? { stop_reason: 'no_change' } : {}), ...(result.screen_change ? { verdict: result.screen_change } : {}) } } : {}) };
        }
      }
    } finally {
      if (!sharesTarget) this.resolved=previousResolved;
      // A long call (a batch, a wait, a recording) is activity until it ends.
      if (acting) this.coordinator.callEnded(this.id);
    }
  }
}

const sessionLevel = sessionTools;
// A device whose developer disk image a pairing job is installing: its helper serves that one request
// for minutes, so any other call would only wait and time out.
function refuseWhilePreparing(id) {
  const job = pairingJobs.preparing(id);
  if (job?.state === 'mounting_ddi') throw new Error(`${id} is getting its developer disk image from pairing job ${job.id}, which can take a few minutes. Call pairing_status with that job until it is ready, then retry.`);
}
const orderWaitMs = 500;
// error: why the device could not be described. On macOS, a RemotePairing helper that got "No route
// to host" says the Poki service may have lost Local Network access (native/bridge/src/remote.rs):
// macOS grants it to the app that started the service, and the service outlives that app.
export const blockedAction = (device, error = '', platform = process.platform, daemon = process.pid) => {
  if (!device.remote) return 'Keep the device connected and unlocked, trust this Mac, and enable Developer Mode / UI Automation.';
  const usual = 'Keep the iPhone unlocked and check its configured address. For Bonjour, keep both devices on the same LAN; for Tailscale, keep both connected and return the iPhone to Wi-Fi to establish a new session.';
  if (platform === 'darwin' && /lost macOS Local Network access/.test(error)) return `If other programs on this Mac reach the iPhone, the Poki service may have lost macOS Local Network access after the app that started it quit. Stop the Poki daemon (pid ${daemon}) and the RemotePairing helper the error names; both start again on the next call. ${usual}`;
  return usual;
};

// One MCP session: who owns leases, background work (recordings, simulated locations) and accepted
// calls, and the per-device state it keeps (one DeviceContext per device it used). Every tool call
// names its device; the session routes it to that device's context and queue (coordination.mjs).
// How poki_mcp_status explains where the session's approval mode comes from, and what it covers.
const approvalSources = { service: 'POKI_MCP_APPROVAL_MODE of the Poki MCP service', client: 'this client\'s POKI_MCP_APPROVAL_MODE or poki mcp --approval-mode', default: 'the default: ask when the client supports MCP elicitation, else host' };
const notGated = 'Taps, typing and other input inside apps, including a delete confirmed with a tap, are not gated.';
function approvalScope(mode, elicitation) {
  if (mode === 'host') return `Poki asks nothing. The MCP client decides whether the tools in approval_covers run: they carry destructiveHint/openWorldHint annotations, and a client that runs tools without asking (LobeHub's default, for example) runs them unconfirmed. ${notGated}`;
  if (mode === 'allow') return `Nobody is asked: the tools in approval_covers run without approval. ${notGated}`;
  if (!elicitation) return `The tools in approval_covers need a person's approval, which Poki asks through the MCP client (MCP elicitation), but this client does not support elicitation, so they are refused. Use a client with elicitation, or approval mode host or allow. ${notGated}`;
  return `Before a tool in approval_covers runs, Poki asks the person through this MCP client (MCP elicitation) and runs it only when they confirm. ${notGated}`;
}

export class Session {
  contexts = new Map(); backgroundDevices = new Map(); physicalNames = new Map();
  // queues: the last accepted call per device, which the next call to it waits for. routing: the
  // last call still being routed, so calls are placed on their queues in the order they arrived.
  queues = new Map(); routing = Promise.resolve(); endings = new Set();
  constructor(coordinator = new Coordination()) { this.coordinator = coordinator; }
  context(id) { return this.contexts.get(id) ?? new DeviceContext(this, id); }
  ownBackground(id, type) { if (!this.backgroundDevices.has(id)) this.backgroundDevices.set(id, new Set()); this.backgroundDevices.get(id).add(type); }
  unownBackground(id, type) { const owned = this.backgroundDevices.get(id); owned?.delete(type); if (!owned?.size) this.backgroundDevices.delete(id); }
  access(target) { this.coordinator.access(this, target); }
  async run(file, args, timeout = 45000) {
    const result = await execute(file, args, { timeout });
    return { stdout: result.stdout.trimEnd(), stderr: result.stderr.trimEnd() };
  }
  // Recordings, locations and pressed input end on the given devices, or on all of them.
  async cleanup(onlyDevices) {
    const recordings = [], locations = [];
    for (const [id, context] of this.contexts) {
      if (onlyDevices && !onlyDevices.has(id)) continue;
      const result = await context.cleanup(onlyDevices);
      recordings.push(...result.recordings); locations.push(...result.locations);
    }
    if (onlyDevices) for (const id of onlyDevices) this.backgroundDevices.delete(id);
    else this.backgroundDevices.clear();
    return { recordings, locations };
  }
  // A closed session takes no more calls: the daemon has dropped it, so work started on it would have
  // no owner that could release or stop it.
  close() { this.closed = true; return this.coordinator.end(this, 'session_closed'); }
  // approval: this call's approval context from the daemon (approval.mjs currentApproval).
  async call(name, args = {}, requestSignal, requestId, order, approval) {
    if (this.closed) throw new Error('This MCP session was closed. Start a new one.');
    if (managementTools.has(name) && name !== 'acquire_device') {
      this.placed(order);
      const parsed = definitions.find(d => d[0] === name)[2].parse(args);
      if (name === 'renew_device') return text(this.coordinator.renew(this, parsed.lease_id, parsed.ttl_seconds ?? 120));
      if (name === 'release_device') return text(await this.coordinator.end(this, 'released', [this.coordinator.require(this, parsed.lease_id).device]));
      // cancel_device: on the lease's device, on the named device, or everywhere.
      const lease = parsed.lease_id === undefined ? undefined : this.coordinator.require(this, parsed.lease_id);
      const named = parsed.device === undefined ? undefined : await this.resolveDevice(parsed.device);
      if (lease && named && lease.device !== named) throw new Error(`lease_id belongs to ${lease.device}, not ${named}.`);
      const scope = lease?.device ?? named;
      return text(await this.coordinator.end(this, 'cancelled', scope === undefined ? undefined : [scope]));
    }
    return this.coordinator.call(this, name, args, requestSignal, requestId, order, approval);
  }
  // Resolves once every call before `order` in its stream has been placed on its queue, or after
  // orderWaitMs when one of them never arrives (cancelled before it was sent): only then are the
  // missing ones skipped.
  inOrder(order) {
    if (!order || typeof order.stream !== 'string' || !Number.isInteger(order.seq)) return Promise.resolve();
    const entry = this.stream(order.stream);
    if (order.seq <= entry.placed + 1) return Promise.resolve();
    return new Promise(resolve => {
      entry.waiters.push({ seq: order.seq, resolve });
      setTimeout(() => { entry.placed = Math.max(entry.placed, order.seq - 1); this.wakeStream(entry); }, orderWaitMs).unref();
    });
  }
  // A shim numbers its calls from 1 for each daemon it reaches (stdio.mjs). placed is the highest seq
  // up to which every call has been placed; done holds calls placed after a gap.
  stream(id) {
    const streams = this.streams ??= new Map();
    if (!streams.has(id)) streams.set(id, { placed: 0, done: new Set(), waiters: [] });
    return streams.get(id);
  }
  // Also called for calls that take no place on a queue (lease management, a call cancelled before it
  // arrived), so the calls after them do not wait for them. A call placed after a gap does not let
  // later calls past the gap.
  placed(order) {
    if (!order || typeof order.stream !== 'string' || !Number.isInteger(order.seq)) return;
    const entry = this.stream(order.stream);
    if (order.seq > entry.placed) entry.done.add(order.seq);
    this.wakeStream(entry);
  }
  wakeStream(entry) {
    for (const seq of entry.done) if (seq <= entry.placed) entry.done.delete(seq);
    while (entry.done.delete(entry.placed + 1)) entry.placed++;
    entry.waiters.sort((a, b) => a.seq - b.seq);
    while (entry.waiters.length && entry.waiters[0].seq <= entry.placed + 1) entry.waiters.shift().resolve();
  }
  async inventory(all = false) {
    // poki-native --list-usb answers {"usbmuxd":false} when no usbmuxd answers: zero USB devices then,
    // not an error — a RemotePairing-only host has no usbmuxd at all. Any other failure surfaces.
    const usb = JSON.parse((await this.run(pokiNative, ['--list-usb'], 8000)).stdout);
    this.usbmuxdDown = usb.usbmuxd === false;
    const physical = new Map();
    for (const device of usb.devices) {
      if (!device.id || physical.has(device.id)) continue;
      physical.set(device.id, { ...device, kind: 'physical', name: this.physicalNames.get(device.id) ?? device.id });
    }
    for (const remote of await remoteDevices()) physical.set(remote.id, remote);
    // With the WebDriverAgent backend and no iPhone this host can see, the phone WDA drives is named
    // by its address, so look and do can still name a device.
    if (!physical.size && process.env.POKI_CUA_BACKEND === 'wda' && process.env.POKI_WDA_URL) {
      const id = `wda:${process.env.POKI_WDA_URL}`;
      physical.set(id, { id, kind: 'physical', name: 'WebDriverAgent', connection: 'WebDriverAgent', wda: true });
    }
    const simulators = await inventorySimulators().catch(() => []);
    return [...physical.values(), ...simulators.filter(d => all || d.state === 'Booted' || usedSimulators.has(d.id))];
  }
  async describeDevices(all) {
    const devices = await this.inventory(all);
    const described = await Promise.all(devices.map(async device => {
      const occupancy = this.coordinator.status(device.id, this);
      if (device.kind === 'simulator' || occupancy.occupied && !occupancy.owned_by_session) return { ...device, ...occupancy };
      if (device.wda) return { ...device, ...occupancy, readiness: 'reached through WebDriverAgent at POKI_WDA_URL; only look and do drive it' };
      try {
        this.access(device);
        if (device.remote) {
          // A job installing its developer disk image holds the helper; asking it now would wait for that.
          const preparing = pairingJobs.preparing(device.id);
          if (preparing) return { ...device, remote: undefined, ...occupancy, pairing_job: preparing.id, readiness: `being prepared by pairing job ${preparing.id} (${preparing.state})` };
          const info = await nativeRequest(device, { op: 'device_info' });
          // An older helper refuses ddi_status (outcome not_sent); then nothing is reported.
          const ddi = await nativeRequest(device, { op: 'ddi_status', services_only: true }, { timeoutMs: 10000 }).catch(() => undefined);
          const developer = typeof ddi?.display_service === 'boolean' ? { display_service: ddi.display_service,
            ...(ddi.display_service ? {} : { action: `Touch and text input need displayservice, which the developer disk image provides, and this iPhone offers none now. Call pair_device with device ${JSON.stringify(device.id)} to install it over Wi-Fi.` }) } : {};
          return { ...device, remote: undefined, name: info.properties.DeviceName ?? device.name, model: info.properties.ProductType, osVersion: info.properties.ProductVersion, ...occupancy, readiness: developer.display_service === false ? 'connected; developer services missing' : 'remote services connected', ...developer };
        }
        const values = await Promise.all(['DeviceName', 'ProductType', 'ProductVersion'].map(async key => {
          const response = await this.run(idevice, ['--udid', device.id, 'lockdown', 'get', key], 8000);
          if (!response.stdout) throw new Error(response.stderr || `No ${key} response`);
          return JSON.parse(response.stdout);
        }));
        this.physicalNames.set(device.id, values[0]);
        return { ...device, name: values[0], model: values[1], osVersion: values[2], ...occupancy, readiness: 'paired device discovered; developer-service availability is checked when used' };
      } catch (error) {
        return { ...device, remote: undefined, blocked: error.message, action: blockedAction(device, error.message) };
      }
    }));
    // Whether enter_passcode can unlock it: a passcode the person saved in the passcode view.
    return Promise.all(described.map(async device => device.kind === 'physical' ? { ...device, ...(streamScreenshots.active(device.id) ? { screenshot_mode: streamScreenshots.status(device.id) } : {}), passcode_saved: await hasPasscode(device.id) } : device));
  }
  // The id a device argument names: an id, or the exact name of one device. A phone is known by its id
  // until it has been asked for its name, so an unmatched name asks the phones that are free.
  async resolveDevice(query) {
    if (this.coordinator.unavailable.has(query)) throw new Error(this.coordinator.unavailable.get(query));
    if (this.contexts.has(query)) return query;
    const list = await this.inventory(true);
    let matches = list.filter(d => names(d, query));
    if (!matches.length) {
      for (const d of list.filter(d => d.kind === 'physical' && !d.remote)) {
        const occupancy = this.coordinator.status(d.id, this);
        if (occupancy.occupied && !occupancy.owned_by_session) continue;
        const value = await this.run(idevice, ['--udid', d.id, 'lockdown', 'get', 'DeviceName']).catch(() => undefined);
        try { d.name = JSON.parse(value.stdout); this.physicalNames.set(d.id, d.name); } catch { continue; }
      }
      matches = list.filter(d => d.name.toLocaleLowerCase() === query.toLocaleLowerCase());
    }
    if (!matches.length) throw new Error(`No connected device is named ${JSON.stringify(query)}. Use list_devices and pass one of its ids as device.`);
    if (matches.length !== 1) throw new Error(`Several devices match ${JSON.stringify(query)}: ${matches.map(d => `${d.name} (${d.id})`).join(', ')}. Pass the id as device.`);
    if (this.coordinator.unavailable.has(matches[0].id)) throw new Error(this.coordinator.unavailable.get(matches[0].id));
    return matches[0].id;
  }
  // A takeover stops other sessions' work on the device, so it is a gated tool: in ask mode the person
  // confirms it through the MCP client that hosts the panel as well as in the panel; in host mode that
  // client asked.
  async approveTakeover(target) {
    if (approvalMode() !== 'ask') return undefined;
    const refusal = await askApproval('screen_takeover', target, 'The screen panel takes the iPhone over: it stops what other sessions are doing on it, their recordings and simulated locations, and keeps them off it while the panel is open.');
    return refusal ? { refused: true, message: refusal.message, detail: { approval: refusal.status } } : undefined;
  }
  // The device a screen panel shows. Watching needs no lease, so a person can see what the agent does
  // with a device it holds and take over from there; screen_input checks the lease for each gesture.
  async screenTarget(query) {
    const id = await this.resolveDevice(query);
    if (this.coordinator.unavailable?.has(id)) throw new Error(this.coordinator.unavailable.get(id));
    const target = (await this.inventory(true)).find(device => device.id === id);
    if (!target) throw new Error(`Device ${id} is not connected. Use list_devices to see the devices available now.`);
    return target;
  }
  // Which devices a call acts on and how to run it. Called in arrival order (Coordination.call).
  async route(name, args) {
    const definition = definitions.find(d => d[0] === name);
    if (!definition) throw new Error(`Unknown tool: ${name}`);
    args = definition[2].parse(args);
    if (sessionLevel.has(name)) return { keys: [], run: () => this.dispatchSession(name, args) };
    // No device keys: a pairing call never waits behind a device's queue, and unpair_device's own
    // operation is not among the work it stops on that device.
    if (pairingTools.has(name)) return { keys: [], run: () => this.dispatchPairing(name, args) };
    // No device keys either: a view's reads must not keep other sessions from taking a lease, and
    // screen_input takes the device's lease and input lock itself.
    if (screenTools.has(name)) return { keys: [], run: () => runScreenTool(this, name, args, { signal: signal(), resolve: query => this.screenTarget(query), approve: target => this.approveTakeover(target) }) };
    // Nor a passcode call: saving a passcode sends nothing to the phone.
    if (passcodeTools.has(name)) return { keys: [], run: () => runPasscodeTool(name, args, { resolve: query => this.screenTarget(query) }) };
    if (name === 'run_code') {
      const named = args.devices;
      if (!Array.isArray(named) || !named.length) throw new Error('run_code needs devices: the ids from list_devices the script may use.');
      const ids = await Promise.all(named.map(query => this.resolveDevice(String(query))));
      for (const id of ids) refuseWhilePreparing(id);
      // Checked before the sandbox starts, so an outdated service refuses the whole script the way it
      // refuses a direct call (with the stale_code marker the stdio shim acts on).
      return { keys: [...new Set(ids)], run: async () => { await requireCurrentCode(); return runCode(this.scriptContext(named, ids), args); } };
    }
    if (name === 'start_simulator' && args.simulator === undefined && args.device === undefined) {
      if (!args.model) throw new Error('Give simulator (name or UDID) or model.');
      // A new simulator has no id yet; creations run one at a time.
      return { keys: ['simulator:create'], run: () => new DeviceContext(this).dispatch(name, args, { direct: true }) };
    }
    const query = name === 'start_simulator' ? args.simulator ?? args.device : args.device;
    if (typeof query !== 'string' || !query) throw new Error(`${name} needs device: an id from list_devices.`);
    const id = await this.resolveDevice(query);
    refuseWhilePreparing(id);
    return { keys: [id], run: () => this.context(id).dispatch(name, args, { direct: true }) };
  }
  // run_code's calls each name a device, which must be one of the devices it named (and holds).
  scriptContext(named, ids) {
    const allowed = new Map(named.map((query, index) => [String(query), ids[index]]));
    for (const id of ids) allowed.set(id, id);
    const contexts = [...new Set(ids)].map(id => this.context(id));
    return {
      dispatch: (tool, toolArgs = {}) => {
        if (pairingTools.has(tool)) throw new Error('Call pairing tools directly, not from run_code.');
        if (screenTools.has(tool)) throw new Error('The screen tools are for the screen view, not for run_code.');
        if (passcodeTools.has(tool)) throw new Error('The passcode tools are for the passcode view, not for run_code.');
        if (sessionLevel.has(tool)) return this.dispatchSession(tool, toolArgs);
        if (tool === 'start_simulator' && toolArgs.model !== undefined) throw new Error('run_code cannot create a simulator: create it first with start_simulator and name it in devices.');
        const query = tool === 'start_simulator' ? toolArgs.simulator ?? toolArgs.device : toolArgs.device;
        if (typeof query !== 'string' || !query) throw new Error(`${tool} needs device: one of ${named.join(', ')}.`);
        const id = allowed.get(query);
        if (!id) throw new Error(`This script may only use the devices it names in devices (${named.join(', ')}); ${query} is not one of them.`);
        return this.context(id).dispatch(tool, toolArgs);
      },
    };
  }
  async dispatchSession(name, original = {}) {
    const args = definitions.find(d => d[0] === name)[2].parse(original);
    checkWork();
    if (name === 'poki_mcp_status') {
      const approval = currentApproval(), mode = approval.mode;
      const deviceTools = definitions.filter(([tool]) => !sessionLevel.has(tool) && !managementTools.has(tool) && !pairingTools.has(tool) && !screenTools.has(tool) && !passcodeTools.has(tool)).length;
      return text({ update: await updateNotice(), implementation: `Poki MCP ${version}`, ...await buildInfo(), registered_device_tools: deviceTools, management_tools: managementTools.size, pairing_tools: pairingTools.size, screen_tools: screenTools.size, passcode_tools: passcodeTools.size, total_tools: definitions.length, devices: (await this.inventory()).length,
        approval_mode: approvalNames[mode], approval_mode_source: approvalSources[approval.source], client_elicitation: approval.elicitation, approval_covers: [...approvedTools],
        approval_scope: approvalScope(mode, approval.elicitation) });
    }
    await requireCurrentCode();
    const devices = await this.describeDevices(args.include_all_simulators);
    // A sole device is the one to name. Several devices, or none, leave the choice to the caller.
    const sole = devices.length === 1 ? { default: devices[0].id, default_note: `The only device listed. Pass device: ${JSON.stringify(devices[0].id)} on every call.` } : {};
    const pairing = { host: pairingJobs.host(this), jobs: pairingJobs.list() };
    return structured({ devices, ...sole, pairing, ...(devices.some(d => d.kind === 'physical') ? {} : { notice: this.usbmuxdDown ? noUsbmuxd : noUsbDevice }), ...(args.include_all_simulators ? { simulator_models: await simulatorModels() } : {}) });
  }
  async dispatchPairing(name, args) {
    if (name === 'pair_device') {
      let device;
      if (args.device !== undefined) {
        const matches = (await remoteDevices()).filter(d => d.id === args.device || d.name.toLocaleLowerCase() === args.device.toLocaleLowerCase());
        if (matches.length !== 1) throw new Error(matches.length ? `Several paired devices match ${JSON.stringify(args.device)}; pass the id.` : `No wirelessly paired device is named ${JSON.stringify(args.device)}. Call pair_device without device to pair a new iPhone.`);
        [device] = matches;
        // Another session's lease keeps this session off the device, preparation included.
        this.access(device);
      }
      // A job's developer-image installation holds the device's input lock (jobs.mjs mount).
      pairingJobs.coordinator ??= this.coordinator;
      const { job, existing } = pairingJobs.start({ name: args.name, device, owner: this });
      const lead = existing ? 'A pairing is already running on this computer; this is its job.' : 'Pairing started.';
      return structured({ job, existing }, `${lead} ${describeJob(job)} Call pairing_status with job ${JSON.stringify(job.job)} about every two seconds: it shows the PIN to type on the iPhone, then reports when the iPhone is ready.`);
    }
    if (name === 'pairing_status') { const job = jobView(pairingJobs.get(args.job)); return structured(job, describeJob(job)); }
    if (name === 'pairing_cancel') { const job = await pairingJobs.cancel(args.job); return structured(job, describeJob(job)); }
    return this.unpair(args.device);
  }
  // Removes a RemotePairing device: its pairing job, every session's work and leases on it, its
  // helper, and its saved pairing. USB devices are not paired by Poki and are refused.
  async unpair(query) {
    const registered = await remoteDevices();
    const matches = registered.filter(d => d.id === query || d.name.toLocaleLowerCase() === query.toLocaleLowerCase());
    if (!matches.length) {
      const known = (await this.inventory(true).catch(() => [])).find(d => d.id === query || d.name === query);
      throw new Error(known ? `${known.name} (${known.id}) is connected over ${known.connection ?? known.kind}, not paired over Wi-Fi by Poki, so unpair_device does not remove it. USB trust is managed on the iPhone and this computer's usbmuxd.` : `No wirelessly paired device is named ${JSON.stringify(query)}. Call list_devices to see the paired ones.`);
    }
    if (matches.length > 1) throw new Error(`Several paired devices match ${JSON.stringify(query)}: ${matches.map(d => `${d.name} (${d.id})`).join(', ')}. Pass the id.`);
    const [target] = matches;
    if (this.coordinator.unavailable.has(target.id)) throw new Error(this.coordinator.unavailable.get(target.id));
    // An approved tool like uninstall_app: in ask mode the person confirms it through the MCP client;
    // in host mode the client did (its annotations mark it destructive); in allow mode nobody is asked.
    const mode = approvalMode();
    const approval = approvalRecord(mode);
    if (mode === 'ask') {
      const refusal = await askApproval('unpair_device', target, 'It stops every session\'s work on this iPhone and deletes the pairing saved on this computer.');
      if (refusal) return { isError: true, ...text({ executed: false, approval: refusal.status, error: refusal.message }), _meta: { stop_reason: refusal.stop } };
    }
    // From here until the pairing is deleted, no session can resolve, lease or act on the device, so
    // nothing can start on it after the cleanup below.
    this.coordinator.unavailable.set(target.id, `${target.name} (${target.id}) is being unpaired. Call list_devices once it finishes.`);
    try { return await this.removePairing(target, approval); }
    finally { this.coordinator.unavailable.delete(target.id); }
  }
  async removePairing(target, approval) {
    await pairingJobs.cancelForDevice(target.id);
    // An open screen panel of it ends too, which releases the phone's camera and microphone.
    screens.closeDevice(target.id, 'device_unpaired');
    // Every session's accepted work, recordings, locations and leases on it end, and their cached
    // state for it goes, so the id no longer resolves anywhere.
    const sessions = new Set([this, ...(this.peers?.() ?? [])]);
    const ended = await Promise.allSettled([...sessions].map(async session => {
      const result = await this.coordinator.end(session, 'unpaired', [target.id]);
      session.contexts.delete(target.id);
      return result.cancelled_operations ?? 0;
    }));
    const cancelled = ended.reduce((sum, outcome) => sum + (outcome.status === 'fulfilled' ? outcome.value : 0), 0);
    // Before its config is deleted: the helper's socket is named after that config's path.
    const helper = await disconnectRemote(target).catch(error => ({ running: undefined, error: error.message }));
    await unregisterRemote(target.id);
    // The pairing is already gone, so a passcode that could not be deleted is reported, not thrown.
    const passcodeError = await removePasscode(target.id).then(() => undefined, error => error.message);
    for (const session of sessions) session.contexts.delete(target.id);
    const phoneCleanup = 'The iPhone may still list this computer as paired. To remove it there too, look in Settings › Privacy & Security › Developer Mode, or in the Developer settings for Clear Trusted Computers (which removes every trusted computer), depending on what your iOS version offers.';
    const passcodeNote = passcodeError ? ` ${passcodeError} Delete passcodes/${target.id} in the state directory.` : '';
    return structured({ unpaired: true, device: { id: target.id, name: target.name }, approval, cancelled_operations: cancelled, helper, removed: ['remote-devices.json entry', `remote/${target.id}/ (configuration and pairing record)`, ...(passcodeError ? [] : ['saved passcode'])], ...(passcodeError ? { passcode_error: passcodeError } : {}), phone_cleanup: phoneCleanup },
      `Removed ${target.name} (${target.id}) from this computer. It no longer appears in list_devices.${passcodeNote} ${phoneCleanup}`);
  }
}
