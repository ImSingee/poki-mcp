import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { once } from 'node:events';
import { mkdir, readFile, writeFile, lstat, unlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { lines as lineReader } from './lines.mjs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { root, stateDir, pokiNative, missingHint } from './config.mjs';
import { checkWork, signal, phase } from './work.mjs';

const starting = new Map();
// The pid each RemotePairing helper greeted with, by socket path: a helper busy with one long request
// (a developer disk image installation) answers no one else, so disconnectRemote may have to stop it.
const helperPids = new Map();
const localHelpers = new Map();
const readOnly = new Set(['ax_tree', 'screenshot', 'device_info', 'display_info', 'panels', 'list_apps']);
let closing = false;

async function stopLocalHelper({ child, exited }) {
  child.kill('SIGTERM');
  const escalation = setTimeout(() => child.kill('SIGKILL'), 1000);
  try { await exited; }
  finally { clearTimeout(escalation); }
}

export async function closeLocalHelpers() {
  closing = true;
  await Promise.allSettled([...localHelpers.values()].map(stopLocalHelper));
}

export async function remoteDevices() {
  let configs;
  try { configs = JSON.parse(await readFile(join(stateDir, 'remote-devices.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  if (!Array.isArray(configs)) throw new Error('remote-devices.json must contain an array.');
  return configs.map(config => {
    if (typeof config.id !== 'string' || typeof config.config_path !== 'string' || !config.config_path.startsWith('/')) throw new Error('Invalid remote device configuration.');
    return { id: config.id, name: config.name ?? config.id, kind: 'physical', connection: 'RemotePairing', remote: config.config_path };
  });
}

function connect(path) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.once('error', reject);
    socket.once('connect', () => resolve(socket));
  });
}

async function connectIfRunning(path) {
  try { return await connect(path); }
  catch (error) { if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error; }
}

// A remote socket outlives its daemon. Record which binary and configuration created that
// particular socket so the next daemon can keep its tunnel across ordinary restarts, while a
// pre-upgrade helper or one still holding an overridden endpoint is retired.
let nativeDigest;
async function remoteBuildStamp(path, configPath) {
  const socket = await lstat(path, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!socket) return;
  nativeDigest ??= readFile(pokiNative).then(bytes => createHash('sha256').update(bytes).digest('hex'))
    .catch(error => { nativeDigest = undefined; throw error; });
  const configDigest = configPath ? await readFile(configPath).then(bytes => createHash('sha256').update(bytes).digest('hex'), () => 'unreadable') : 'untracked';
  // The helper reads its idle limit when it starts, so one started with another limit is replaced.
  return `${socket.dev}:${socket.ino}:${socket.birthtimeNs}:${await nativeDigest}:${configDigest}:${process.env.POKI_DEVICE_IDLE_MINUTES ?? ''}`;
}

export async function recordRemoteBuild(path, configPath) {
  await writeFile(path + '.build', await remoteBuildStamp(path, configPath), { mode: 0o600 });
}

async function currentRemoteHelper(path, configPath) {
  const stamp = await remoteBuildStamp(path, configPath);
  if (!stamp) return false;
  const recorded = await readFile(path + '.build', 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  return recorded === stamp;
}

// macOS Unix socket names are limited to 104 bytes, regardless of the state directory's length.
async function socketPath(target) {
  const directory = `/tmp/poki-${target.remote ? 'remote' : 'native'}-${process.getuid()}`;
  await mkdir(directory, { mode: 0o700, recursive: true });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('Remote socket directory must be private and owned by this user.');
  return join(directory, createHash('sha256').update(target.remote ?? JSON.stringify([root, stateDir, process.pid, target.id])).digest('hex').slice(0, 24) + '.sock');
}

// Asks a running RemotePairing helper to close its tunnel and exit. A helper that is not running is
// left alone: none is started just to stop it. One that does not confirm in time (busy with another
// request) is stopped with SIGTERM when this daemon knows its pid. Resolves { running, disconnected,
// stopped? }.
export async function disconnectRemote(target, { timeoutMs = 5000 } = {}) {
  const path = await socketPath(target);
  // A helper still starting (for a call that was aborted meanwhile) would come up after this and
  // serve a configuration about to be deleted: let it finish starting, then stop it too.
  await starting.get(path)?.catch(() => {});
  const socket = await connectIfRunning(path);
  if (!socket) return { running: false, disconnected: false };
  return disconnectSocket(socket, path, timeoutMs, true);
}

async function disconnectSocket(socket, path, timeoutMs, force) {
  const result = await askToDisconnect(socket, path, timeoutMs);
  const pid = helperPids.get(path);
  if (result.disconnected) {
    // The helper answers before it finishes: it still releases its input session and removes its
    // socket file. Returning earlier would let a replacement start at the same path and lose its
    // socket to the old helper's cleanup, so wait for the process to end (and end it if it lingers).
    if (pid) {
      for (let waited = 0; !(await processGone(pid)) && waited < 10000; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
      if (!(await processGone(pid))) await stopProcess(pid);
    }
    helperPids.delete(path);
    await unlink(path).catch(() => {});
    await unlink(path + '.build').catch(() => {});
    return result;
  }
  if (!force) return result;
  if (!pid) return { ...result, stopped: false, note: 'The helper did not confirm and its process is unknown to this service; it ends when its tunnel closes or the computer restarts.' };
  const stopped = await stopProcess(pid);
  helperPids.delete(path);
  if (stopped) {
    await unlink(path).catch(() => {});
    await unlink(path + '.build').catch(() => {});
  }
  return { ...result, stopped, pid };
}

// Whether a process has exited. A zombie (exited, not yet reaped: its parent is a PID 1 that does not
// reap adopted children, such as a container started without --init) has exited too, though
// kill(pid, 0) still succeeds for it.
// Asynchronous, because the service polls it: a synchronous ps would stall every other session.
export async function processGone(pid) {
  try { process.kill(pid, 0); } catch (error) { return error.code === 'ESRCH'; }
  try {
    if (process.platform === 'linux') return /^\d+ \(.*\) Z/.test(await readFile(`/proc/${pid}/stat`, 'utf8'));
    return /^Z/.test((await execFileAsync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })).stdout.trim());
  } catch { return false; }
}

// SIGTERM, then SIGKILL after two seconds. Resolves whether the process is gone.
async function stopProcess(pid) {
  const gone = processGone.bind(null, pid);
  try { process.kill(pid, 'SIGTERM'); } catch (error) { return error.code === 'ESRCH'; }
  for (let waited = 0; waited < 4000; waited += 50) {
    if (await gone()) return true;
    if (waited === 2000) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return gone();
}

function askToDisconnect(socket, path, timeoutMs) {
  return new Promise(resolve => {
    const lines = lineReader(socket);
    let greeted = false, reply;
    const timer = setTimeout(() => socket.destroy(), timeoutMs);
    lines.on('line', line => {
      if (!greeted) {
        greeted = true;
        try { const { pid } = JSON.parse(line); if (Number.isSafeInteger(pid) && pid > 1) helperPids.set(path, pid); } catch {}
        socket.write('{"op":"disconnect"}\n');
        return;
      }
      try { reply = JSON.parse(line); } catch {}
      socket.end();
    });
    socket.on('error', () => {});
    socket.once('close', () => {
      clearTimeout(timer); lines.close();
      resolve({ running: true, disconnected: reply?.disconnected === true });
    });
  });
}

async function socketFor(target) {
  if (!target.remote && closing) throw new Error('Local native helpers are shutting down.');
  const path = await socketPath(target);
  if (!starting.has(path) && (!target.remote || await currentRemoteHelper(path, target.remote))) {
    const socket = await connectIfRunning(path);
    if (socket) return { socket, path };
  }
  if (!starting.has(path)) {
    const started = (async () => {
      if (target.remote) {
        // Another caller may already have completed the replacement during the first check.
        const current = await currentRemoteHelper(path, target.remote);
        const socket = await connectIfRunning(path);
        if (socket) {
          if (current) { socket.destroy(); return; }
          const result = await disconnectSocket(socket, path, 5000, false);
          if (!result.disconnected) throw new Error('The previous RemotePairing helper did not confirm shutdown. Retry after its work finishes.');
        }
      }
      const previous = localHelpers.get(path);
      if (previous) await stopLocalHelper(previous);
      try {
        const stale = await lstat(path);
        if (!stale.isSocket() || stale.uid !== process.getuid()) throw new Error('Unexpected file at the remote socket path.');
        await unlink(path);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (!target.remote && closing) throw new Error('Local native helpers are shutting down.');
      const args = target.remote ? ['--remote-server', target.remote, path] : ['--local-server', target.id, path];
      const child = spawn(pokiNative, args, { detached: Boolean(target.remote), stdio: [target.remote ? 'ignore' : 'pipe', 'pipe', process.env.POKI_MCP_NATIVE_TRACE ? 'inherit' : 'pipe'] });
      if (process.env.POKI_MCP_NATIVE_TRACE) console.error(JSON.stringify({ event: 'native_helper_started', pid: child.pid, transport: target.remote ? 'remote' : 'local' }));
      // Keep draining stderr for the helper's lifetime: a closed pipe would turn its later writes into a panic.
      let stderr = '';
      child.stderr?.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); }).unref();
      if (!target.remote) {
        const exited = once(child, 'exit').catch(() => {}).then(async () => {
          await unlink(path).catch(() => {});
          if (localHelpers.get(path)?.child === child) localHelpers.delete(path);
        });
        localHelpers.set(path, { child, exited });
        child.stdin.on('error', () => {});
      }
      const lines = lineReader(child.stdout);
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { child.kill(); reject(new Error('Remote helper did not start.')); }, 5000);
          const done = (error) => { clearTimeout(timer); error ? reject(error) : resolve(); };
          child.once('error', error => done(new Error(`Cannot start the native helper ${pokiNative}: ${error.message}. ${missingHint}`)));
          child.once('close', (code, signal) => {
            const status = signal ? `signal ${signal}` : `exit code ${code}`;
            const tail = stderr.trim().split('\n').slice(-5).join('\n');
            const hint = signal === 'SIGKILL' ? ` This can happen when ${pokiNative} is overwritten while an older helper still runs. Rebuild or reinstall it, then restart Poki.` : '';
            done(new Error(`${target.remote ? 'Remote' : 'Native'} helper stopped before becoming ready (${status}).${hint}${tail ? `\nHelper stderr:\n${tail}` : ''}`));
          });
          lines.once('line', line => { if (line === '{"ready":true}') done(); else done(new Error('Invalid remote helper greeting.')); });
        });
      } finally { lines.close(); child.stdout.destroy(); child.unref(); }
      if (target.remote) await recordRemoteBuild(path, target.remote);
    })();
    starting.set(path, started);
    started.finally(() => starting.delete(path)).catch(() => {});
  }
  await starting.get(path);
  return { socket: await connect(path), path };
}

// Remote recovery is keyed by the device configuration: every concurrent caller whose helper
// failed for the same endpoint shares one mDNS recovery. The cache file itself is updated only by
// the native command after pair-verify and the RSD/device-identity handshake have succeeded.
const recovering = new Map();

async function remoteEndpoint(configPath) {
  try {
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    return { host: config.host, port: config.port };
  } catch { return {}; }
}

function endpointChanged(before, result) {
  return result.rediscovered === true && (before.host !== result.host || before.port !== result.port);
}

function recoveryError(failure, result, detail) {
  const message = detail ?? result?.error;
  const error = new Error(message ? `${failure.message}
RemotePairing rediscovery: ${message}` : failure.message);
  error.reason = result?.reason ?? 'rediscovery_failed';
  error.cause = failure;
  return error;
}

function recoveryCancellation(explicit) {
  const current = signal();
  if (explicit && current) return AbortSignal.any([explicit, current]);
  return explicit ?? current;
}

async function waitForRecovery(task, cancellation) {
  if (!cancellation) return task;
  if (cancellation.aborted) throw cancellation.reason ?? new DOMException('Request cancelled', 'AbortError');
  return new Promise((resolve, reject) => {
    const aborted = () => reject(cancellation.reason ?? new DOMException('Request cancelled', 'AbortError'));
    cancellation.addEventListener('abort', aborted, { once: true });
    task.then(
      result => { cancellation.removeEventListener('abort', aborted); resolve(result); },
      error => { cancellation.removeEventListener('abort', aborted); reject(error); },
    );
  });
}

async function rediscoverRemote(target, failure, cancellation) {
  let task = recovering.get(target.remote);
  if (!task) {
    task = (async () => {
      const before = await remoteEndpoint(target.remote);
      let result;
      try {
        const { stdout, stderr } = await execFileAsync(pokiNative, ['--rediscover-remote', target.remote], { timeout: 40000, maxBuffer: 1024 * 1024 });
        try { result = JSON.parse(stdout); }
        catch { throw new Error(`The native rediscovery command returned invalid output.${stderr ? `\nHelper stderr:\n${stderr.trim()}` : ''}`); }
      } catch (error) {
        if (!result) {
          const detail = [error.stderr, error.stdout, error.message].filter(Boolean).join('\n').trim();
          return { rediscovered: false, reason: 'rediscovery_command_failed', error: `The native rediscovery command failed: ${detail}` };
        }
      }
      if (result.rediscovered === true) {
        result.endpoint_changed = endpointChanged(before, result);
        // Reloading the configuration requires replacing this device's helper. The old helper is
        // independent and may outlive the daemon, so restarting Poki alone has never been enough.
        try {
          const prepared = await socketFor(target);
          // The connection proves the replacement is accepting clients. Read its greeting before
          // closing so the helper is not handed a reset while it is still writing that greeting.
          await new Promise(resolve => {
            const timer = setTimeout(resolve, 1000);
            prepared.socket.once('data', () => { clearTimeout(timer); resolve(); });
            prepared.socket.once('error', () => { clearTimeout(timer); resolve(); });
          });
          prepared.socket.destroy();
          result.helper_rebuilt = result.endpoint_changed === true;
          result.helper_ready = true;
        } catch (error) {
          result.helper_ready = false;
          result.reason = 'helper_replacement_blocked';
          result.error = `A verified endpoint was found, but the old RemotePairing helper could not be replaced: ${error.message}`;
        }
      }
      return result;
    })().finally(() => { if (recovering.get(target.remote) === task) recovering.delete(target.remote); });
    recovering.set(target.remote, task);
  }
  const result = await waitForRecovery(task, cancellation);
  if (result.rediscovered === true && result.helper_ready === true) return result;
  throw recoveryError(failure, result);
}

async function withRemoteRecovery(target, failure, retry, explicitSignal) {
  if (!target.remote || failure?.reason !== 'remote_connection_failed') throw failure;
  const cancellation = recoveryCancellation(explicitSignal);
  cancellation?.throwIfAborted();
  await rediscoverRemote(target, failure, cancellation);
  cancellation?.throwIfAborted();
  return retry();
}

// The first request to a remote device otherwise pays for starting the
// helper and establishing its device session inline, inside that tool
// call, where it can outlast the client's own request timeout and make
// the call look hung. Warming at daemon start moves the cost off the
// first call. A failure only means the device is unreachable right now;
// the first real call then pays the same cost it always did.
export async function warmRemote(target) {
  await nativeRequest(target, { op: 'device_info' });
}

// timeoutMs: how long the helper may take to answer (default two minutes). Installing a developer disk
// image over Wi-Fi takes longer.
async function nativeRequestOnce(target, request, { timeoutMs = 120000 } = {}) {
  checkWork();
  const callerSignal = signal();
  const { socket, path } = await phase('native_helper', () => socketFor(target));
  try { checkWork(); } catch (error) { socket.destroy(); throw error; }
  return phase('native_request', () => new Promise((resolve, reject) => {
    const lines = lineReader(socket);
    let pid, outcome, abortReason;
    const abort = reason => {
      abortReason = reason;
      socket.destroy();
    };
    const onAbort = () => abort(callerSignal.reason);
    const timer = setTimeout(() => abort(new DOMException('Remote operation timed out; inspect before retrying input.', 'TimeoutError')), timeoutMs);
    callerSignal?.addEventListener('abort', onAbort, { once: true });
    lines.on('line', line => {
      if (abortReason) return;
      let value;
      try { value = JSON.parse(line); } catch { abort(new Error('Invalid remote helper response. Inspect before retrying input.')); return; }
      if (!pid) {
        if (!Number.isSafeInteger(value.pid) || value.pid <= 1) { abort(new Error('Invalid remote helper identity.')); return; }
        pid = value.pid;
        if (target.remote) helperPids.set(path, pid);
        if (callerSignal?.aborted) { abort(callerSignal.reason); return; }
        socket.write(JSON.stringify(request) + '\n');
      } else { outcome = value; socket.end(); }
    });
    const helperName = target.remote ? 'Remote' : 'Native';
    socket.on('error', () => { abortReason ??= new Error(!target.remote && readOnly.has(request.op) ? 'Native helper connection closed during a read.' : `${helperName} helper connection closed. Input may have been delivered; inspect before retrying.`); });
    socket.once('close', async () => {
      clearTimeout(timer); lines.close();
      callerSignal?.removeEventListener('abort', onAbort);
      // A local helper finishes an abandoned read before serving anyone else, so end it as a one-shot read would end.
      const helper = !target.remote && pid && !outcome && abortReason && readOnly.has(request.op) && localHelpers.get(path);
      if (helper && helper.child.pid === pid) await stopLocalHelper(helper);
      if (abortReason) reject(abortReason);
      else if (!outcome) reject(new Error(`${helperName} helper closed without confirming the action. Inspect before retrying input.`));
      else if (outcome.transport_error || outcome.reason === 'remote_connection_failed') {
        // Rust reports input that provably never reached the phone as a structured not-sent
        // outcome rather than transport_error. Both forms are safe for one rediscovery retry;
        // ambiguous input carries no remote_connection_failed reason.
        const error = new Error(outcome.error ?? 'Remote operation failed.');
        if (typeof outcome.reason === 'string') error.reason = outcome.reason;
        reject(error);
      } else resolve(outcome);
    });
  }));
}

// A connection failure is reported before the requested operation is sent to the phone, so one
// transparent retry after verified rediscovery cannot repeat input. Other failures are never retried.
export async function nativeRequest(target, request, options = {}) {
  try { return await nativeRequestOnce(target, request, options); }
  catch (failure) {
    return withRemoteRecovery(target, failure, () => nativeRequestOnce(target, request, options));
  }
}

// media_subscribe: the phone's screen video over its own connection to the helper. Resolves with
// the helper's reply once subscribed; then onFrame receives each frame until either side closes
// (`closed` resolves). Frames: u32 length | u8 flags | u64 seq | u64 pts_us | u16 config length |
// config | Annex-B (native/bridge/src/video.rs).
// The subscription asks for status records too: flag 8, the same header, and a JSON body,
// { media: 'down', error } when the phone's media session is down (the helper reopens it while
// this subscription stays open) and { media: 'live' } when frames flow again. onStatus receives
// them. A helper from before status records ignores the request and sends frames only.
// The helper opens the phone's media session before it replies, which can take as long as opening
// a tunnel (25 s). A helper that never replies, or a caller that gives up, ends the attempt.
export const SUBSCRIBE_TIMEOUT_MS = 40000;
async function nativeSubscribeOnce(target, onFrame, { signal, timeoutMs = SUBSCRIBE_TIMEOUT_MS, onStatus } = {}) {
  signal?.throwIfAborted();
  const { socket } = await socketFor(target);
  let buffer = Buffer.alloc(0), stage = 'hello', resolveReply, rejectReply, resolveClosed;
  const replied = new Promise((resolve, reject) => { resolveReply = resolve; rejectReply = reject; });
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  const fail = error => { rejectReply(error); socket.destroy(); };
  const timer = setTimeout(() => fail(new DOMException('The screen video did not start in time.', 'TimeoutError')), timeoutMs);
  const aborted = () => fail(signal.reason);
  signal?.addEventListener('abort', aborted, { once: true });
  // Only the handshake: once subscribed, the subscription belongs to every viewer of the device.
  replied.finally(() => { clearTimeout(timer); signal?.removeEventListener('abort', aborted); }).catch(() => {});
  if (signal?.aborted) aborted();
  socket.on('data', chunk => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    while (stage !== 'frames') {
      const newline = buffer.indexOf(10);
      if (newline < 0) { if (buffer.length > 65536) fail(new Error('Invalid native helper reply.')); return; }
      let value;
      try { value = JSON.parse(buffer.subarray(0, newline).toString('utf8')); } catch { fail(new Error('Invalid native helper reply.')); return; }
      buffer = buffer.subarray(newline + 1);
      if (stage === 'hello') {
        if (!Number.isSafeInteger(value.pid) || value.pid <= 1) { fail(new Error('Invalid native helper identity.')); return; }
        stage = 'reply';
        socket.write(JSON.stringify({ op: 'media_subscribe', status: true }) + '\n');
      } else {
        if (!value.subscribed) { fail(Object.assign(new Error(value.error ?? 'The screen video could not start.'), { reason: value.reason })); return; }
        stage = 'frames';
        resolveReply(value);
      }
    }
    while (buffer.length >= 4) {
      const length = buffer.readUInt32BE(0);
      if (length < 19 || length > 64 * 1024 * 1024) { socket.destroy(new Error('Invalid screen frame.')); return; }
      if (buffer.length < 4 + length) return;
      const frame = buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
      const flags = frame[0], configLength = frame.readUInt16BE(17);
      if (flags & 8) {
        let status;
        try { status = JSON.parse(frame.subarray(19).toString('utf8')); } catch {}
        if (status?.media === 'down') onStatus?.({ media: 'down', error: typeof status.error === 'string' ? status.error : 'The iPhone\'s screen video stopped.' });
        else if (status?.media === 'live') onStatus?.({ media: 'live' });
        continue;
      }
      if (19 + configLength > frame.length) { socket.destroy(new Error('Invalid screen frame.')); return; }
      onFrame({
        seq: Number(frame.readBigUInt64BE(1)), pts_us: Number(frame.readBigUInt64BE(9)),
        key: Boolean(flags & 1), reset: Boolean(flags & 4),
        config: flags & 2 ? Buffer.from(frame.subarray(19, 19 + configLength)) : undefined,
        data: Buffer.from(frame.subarray(19 + configLength)),
      });
    }
  });
  socket.on('error', error => fail(error));
  socket.on('close', () => { rejectReply(new Error('The native helper closed the screen video.')); resolveClosed(); });
  const reply = await replied;
  return { reply, closed, close: () => socket.destroy() };
}

export async function nativeSubscribe(target, onFrame, options = {}) {
  try { return await nativeSubscribeOnce(target, onFrame, options); }
  catch (failure) {
    return withRemoteRecovery(target, failure, () => nativeSubscribeOnce(target, onFrame, options), options.signal);
  }
}

export function nativeKeyframe(target) {
  return nativeRequest(target, { op: 'media_keyframe' });
}

