// Screenshots taken from the iPhone's screen video instead of its screenshot service, for a bounded
// time (set_screenshot_mode). The mode holds a viewer of its own on the device's stream (hub.mjs), so
// it needs no screen panel and no panel setting ends it; it ends at its deadline, when turned off, or
// when the device is disconnected.
//
// A still screen sends no video, so the newest frame received does not prove what is on the screen
// now: the stream may have stalled. Each screenshot therefore asks the phone for a key frame and uses
// the one that answers (ScreenHub.freshKeyFrame). When none comes, the caller takes a screenshot
// through the screenshot service and the result says so; an older picture is never returned.
import { spawn as spawnProcess } from 'node:child_process';
import sharp from 'sharp';
import { describe } from './codec.mjs';
import { screens as defaultScreens } from './hub.mjs';

export const DEFAULT_MINUTES = 60, MAX_MINUTES = 240;
// After the stream failed to answer, screenshots go straight to the screenshot service for this long
// instead of each waiting for the same timeout.
export const RETRY_AFTER_MS = 30_000;
const DECODE_TIMEOUT_MS = 10_000;
// An iPhone's video can be larger than its screen: the picture is at the top left and the encoder fills
// the rest with black (measured: a 1320 x 2868 screen in a 1328 x 2896 video). Scaled as a whole it would
// move every point, so that border is cut off. At most this many pixels, and on average no brighter than
// this in its outer half: compression lets bright edges of the picture bleed into the inner one.
const MAX_BORDER = 64, BORDER_BRIGHTNESS = 24;
// A video of another scale may differ from the screen's proportions by this many pixels of rounding.
const ROUNDING = 2;

// One HEVC key frame (Annex-B, parameter sets included) as raw RGB.
export function decodeKeyFrame({ config, data }, { spawn = spawnProcess } = {}) {
  const size = describe('hevc', config ?? data);
  if (!size) return Promise.reject(new Error('The video key frame does not say its size.'));
  const { width, height } = size;
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'hevc', '-i', 'pipe:0', '-an', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [];
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), DECODE_TIMEOUT_MS);
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-1000); });
    child.stdin.on('error', () => {});
    child.once('error', error => { clearTimeout(timer); reject(new Error(`ffmpeg could not decode the screen video: ${error.message}`)); });
    child.once('close', code => {
      clearTimeout(timer);
      const pixels = Buffer.concat(chunks);
      if (pixels.length !== width * height * 3) reject(new Error(`ffmpeg could not decode the screen video: ${stderr.trim() || `exit code ${code}`}`));
      else resolve({ pixels, width, height });
    });
    child.stdin.end(data);
  });
}

// Whether two pictures show the same screen. Video compression changes pixels slightly from one key
// frame of a still screen to the next, so bytes cannot be compared. Unequal when a few pixels differ
// strongly (a digit changed) or many differ a little (a row was highlighted).
export async function sameScreen(a, b) {
  const [one, two] = await Promise.all([a, b].map(png => sharp(png).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true })));
  if (one.info.width !== two.info.width || one.info.height !== two.info.height || one.data.length !== two.data.length) return false;
  let strong = 0, slight = 0;
  for (let i = 0; i < one.data.length; i += 3) {
    const difference = Math.max(Math.abs(one.data[i] - two.data[i]), Math.abs(one.data[i + 1] - two.data[i + 1]), Math.abs(one.data[i + 2] - two.data[i + 2]));
    if (difference > 48 && ++strong >= 6) return false;
    if (difference > 16) slight++;
  }
  return slight < one.info.width * one.info.height / 100;
}

const sleepingTimer = (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return timer; };

export class StreamScreenshots {
  modes = new Map(); notices = new Map();
  constructor({ screens = defaultScreens, decode = decodeKeyFrame, retryAfterMs = RETRY_AFTER_MS } = {}) { Object.assign(this, { screens, decode, retryAfterMs }); }

  active(id) { return this.modes.has(id); }
  status(id) {
    const mode = this.modes.get(id);
    return mode ? { mode: 'video', ends_at: mode.endsAt } : { mode: 'system' };
  }

  // Turns the mode on, or gives a running one a new deadline. `measure()` takes one screenshot
  // through the screenshot service and resolves its size in points and `pixels`, which coordinates go by. Rejects,
  // with nothing left open, unless the phone answers a key frame request and its picture fits.
  async start(target, { minutes = DEFAULT_MINUTES, measure, signal }) {
    const running = this.modes.get(target.id);
    if (running) { this.schedule(running, minutes); return this.status(target.id); }
    const viewer = await this.screens.open(target, { codecs: ['hevc'], signal, held: true });
    const mode = { id: target.id, viewer };
    try {
      const key = await viewer.hub.freshKeyFrame({ signal });
      // A key frame that only a restarted media session brought: every screenshot would restart it.
      if (key.reset) throw new Error('This iPhone did not answer a key frame request, so a current picture cannot be told from an old one.');
      const picture = await this.picture(key);
      mode.size = await measure();
      mode.landscape = mode.size.width > mode.size.height;
      mode.part = this.shown(mode, picture);
      if (!mode.part) throw new Error(`The screen video is ${picture.width} × ${picture.height} pixels, which does not match the screen's ${mode.size.width} × ${mode.size.height} points.`);
      mode.shape = `${picture.width}x${picture.height}`;
      signal?.throwIfAborted();
      if (viewer.closed) throw new Error(viewer.ended?.message ?? 'The screen stream ended.');
    } catch (error) { viewer.close(); throw error; }
    viewer.onClose = ended => this.ended(mode, ended?.message ?? 'The screen stream ended.');
    this.notices.delete(target.id);
    this.modes.set(target.id, mode);
    this.schedule(mode, minutes);
    return this.status(target.id);
  }

  schedule(mode, minutes) {
    clearTimeout(mode.timer);
    mode.until = performance.now() + minutes * 60000;
    mode.endsAt = new Date(Date.now() + minutes * 60000).toISOString();
    mode.timer = sleepingTimer(() => this.expire(mode), minutes * 60000);
  }
  expire(mode) { this.ended(mode, 'Its time ran out.'); mode.viewer.close(); }
  ended(mode, reason) {
    clearTimeout(mode.timer);
    if (this.modes.get(mode.id) !== mode) return;
    this.modes.delete(mode.id);
    if (reason) this.notices.set(mode.id, `Video screenshots ended, so this came from the screenshot service. ${reason}`);
  }
  stop(id) {
    const mode = this.modes.get(id);
    this.notices.delete(id);
    if (!mode) return false;
    this.ended(mode); mode.viewer.close();
    return true;
  }
  // Said once, on the first screenshot after the mode ended on its own.
  takeNotice(id) { const notice = this.notices.get(id); this.notices.delete(id); return notice; }

  // Decoded once per key frame, however many callers share it.
  picture(key) { return key.picture ??= this.decode(key); }

  // The part of the picture that shows the screen, from its top left corner: { width, height } in
  // pixels, or undefined when it cannot be told.
  shown(mode, { pixels, width, height }) {
    const { width: w, height: h } = mode.size.pixels, turned = (w > h) !== (width > height);
    const screen = turned ? { width: h, height: w } : { width: w, height: h };
    const right = width - screen.width, below = height - screen.height;
    if (right >= 0 && below >= 0 && right <= MAX_BORDER && below <= MAX_BORDER) {
      const dark = (left, top) => {
        let sum = 0, count = 0;
        for (let y = top; y < height; y++) for (let at = (y * width + left) * 3, end = (y + 1) * width * 3; at < end; at++) { sum += pixels[at]; count++; }
        return !count || sum / count <= BORDER_BRIGHTNESS;
      };
      return dark(width - Math.ceil(right / 2), 0) && dark(0, height - Math.ceil(below / 2)) ? screen : undefined;
    }
    return Math.abs(width * screen.height / screen.width - height) <= ROUNDING ? { width, height } : undefined;
  }

  // What accessibility says about the interface: landscape, portrait, or undefined when unclear. The
  // video may keep the panel's own orientation while an app is rotated.
  noteOrientation(id, landscape) { const mode = this.modes.get(id); if (mode && landscape !== undefined) mode.landscape = landscape; }
  size(id) { return this.modes.get(id)?.size; }

  // The screen now: { png, width, height } in points with the full-size picture, { fallback } when the
  // stream cannot show it, or undefined when the mode is off. `orient()` has accessibility say how the
  // screen is turned (noteOrientation): a rotation leaves no trace in a video that does not rotate.
  async capture(id, { measure, orient, signal } = {}) {
    const mode = this.modes.get(id);
    if (!mode) return undefined;
    if (performance.now() >= mode.until) { this.expire(mode); return undefined; }
    if (mode.retryAt > performance.now()) return { fallback: mode.failure };
    const down = mode.viewer.hub.sourceError();
    if (down) return { fallback: down };
    let picture;
    // At the same time as the picture, so it adds no wait of its own. Without an answer the last known orientation stands.
    const oriented = Promise.race([Promise.resolve(orient?.()).catch(() => {}), new Promise(done => setTimeout(done, orient ? 2500 : 0).unref())]);
    try { picture = await this.picture(await mode.viewer.hub.freshKeyFrame({ signal })); await oriented; }
    catch (error) {
      if (signal?.aborted) throw error;
      mode.failure = error.message; mode.retryAt = performance.now() + this.retryAfterMs;
      return { fallback: error.message };
    }
    // Another picture size (a rotation, a fold, a new media session): measured again before it is trusted.
    const shape = `${picture.width}x${picture.height}`;
    if (shape !== mode.shape) {
      const size = await measure();
      const sideways = (size.width > size.height) !== (picture.width > picture.height);
      mode.size = size; mode.landscape = size.width > size.height;
      const part = sideways ? undefined : this.shown(mode, picture);
      if (part) { mode.shape = shape; mode.part = part; }
      return { fallback: 'The screen video changed size, so the screen was measured again.', frame: size };
    }
    const landscape = picture.width > picture.height;
    if (mode.landscape !== undefined && mode.landscape !== landscape) {
      const size = await measure();
      // Turned back since accessibility last said so: the next screenshot uses the video again.
      mode.landscape = size.width > size.height;
      return { fallback: 'The screen is rotated and its video is not.', frame: size };
    }
    const long = Math.max(mode.size.width, mode.size.height), short = Math.min(mode.size.width, mode.size.height);
    const png = await sharp(picture.pixels, { raw: { width: picture.width, height: picture.height, channels: 3 } }).extract({ left: 0, top: 0, ...mode.part }).png({ compressionLevel: 3 }).toBuffer();
    return { png, width: landscape ? long : short, height: landscape ? short : long };
  }
}

export const streamScreenshots = new StreamScreenshots();
