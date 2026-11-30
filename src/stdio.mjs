// The stdio MCP server an MCP client starts. It answers tools/list itself and forwards each tools/call
// to the one shared daemon for this state directory. Only a tool call starts that daemon when none
// runs (src/daemon-launch.mjs); nothing else this shim sends does, so a daemon the user stopped stays
// stopped until the next call. The daemon's token stays in mcp.json (mode 0600); clients never see it.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createServer } from './tools.mjs';
import { endpointFile } from './config.mjs';
import { sanitizeClientName } from './pairing/wireless.mjs';
import { randomUUID } from 'node:crypto';
import { version } from './build-info.mjs';
import { ensureDaemon, runningDaemon, daemonUpdateReason, sameDaemon } from './daemon-launch.mjs';
import { configuredApproval, stricterApproval } from './approval.mjs';
import { formElicitation } from './elicitation.mjs';

let endpoint;
const session = process.env.POKI_MCP_SESSION ?? randomUUID();
// While this shim lives it says so every heartbeatMs. The daemon closes a session whose shim has gone
// quiet (killed without closing it), even while that session holds leases or background work. Process
// ids are not used for this: the daemon may run in another PID namespace (a container).
const heartbeatMs = Math.min(60000, Math.max(100, Number(process.env.POKI_MCP_HEARTBEAT_MS) || 10000));
// Calls travel to the daemon as separate HTTP requests, which may arrive out of order. Each carries
// its place in this shim's order, and the daemon queues them on their devices in that order. The
// numbering starts again at 1 for every daemon this shim reaches, and a call is numbered when it is
// sent: a call sent again to a new daemon takes its place there before any call made after it.
let stream = randomUUID(), sequence = 0;
const nextOrder = () => ({ stream, seq: ++sequence });
const send = (path, init, to = endpoint) => {
  const headers = new Headers(init?.headers);
  headers.set('Authorization', `Bearer ${to.token}`);
  headers.set('x-poki-mcp-session', session);
  headers.set('x-poki-mcp-heartbeat-ms', String(heartbeatMs));
  // The real client's own name, once it has initialized this shim: the daemon names its pairing
  // advertisement after it. Sanitized first, so the header stays small and the name well-formed
  // (encodeURIComponent throws on a lone surrogate); encoded, because a name need not be ASCII.
  const client = sanitizeClientName(clientName());
  if (client) headers.set('x-poki-mcp-client-name', encodeURIComponent(client));
  // Whether the real client takes elicitation, so the daemon can ask the person through it (and picks
  // this session's default approval mode from it), and the approval mode this shim's environment asks
  // for. Sent every time: a daemon reached after a restart has seen no initialize from this shim.
  const elicitation = realElicitation();
  if (elicitation !== undefined) headers.set('x-poki-mcp-elicitation', elicitation ? 'form' : 'none');
  if (requestedMode) headers.set('x-poki-mcp-approval-mode', requestedMode);
  // The daemon this shim found; another at the same address answers 421.
  if (to.instance) headers.set('x-poki-mcp-instance', to.instance);
  return fetch(new URL(path, to.url), { ...init, headers });
};
const refused = error => error.cause?.code === 'ECONNREFUSED';
const lost = error => error.name === 'TypeError' && error.cause ? new Error('The connection to Poki MCP was lost during this call. The device may already have acted, so look at the screen before retrying.') : error;
// POKI_MCP_AUTOSTART=0: this client only uses a daemon that runs (a container whose daemon runs in
// another container, which has the USB connection).
const autostart = process.env.POKI_MCP_AUTOSTART !== '0';
const unavailable = () => Object.assign(new Error(autostart
  ? `Poki MCP is not running (no service answers for ${endpointFile}). The next tool call starts it.`
  : `Poki MCP is not running (no service answers for ${endpointFile}), and POKI_MCP_AUTOSTART=0 keeps this client from starting one. Start the service, then retry.`), { code: 'poki_unavailable' });
// The approval mode this client's environment asks for explicitly (POKI_MCP_APPROVAL_MODE, or poki mcp
// --approval-mode). The daemon applies it to this session unless the service has a mode of its own
// (an npm start service with POKI_MCP_APPROVAL_MODE); when that one is weaker, calls are refused
// rather than run under it.
let modeError;
const requestedMode = (() => { try { return configuredApproval(); } catch (error) { modeError = `${error.message} Fix it in this client's MCP configuration; no tool runs until then.`; return undefined; } })();
let modeConflict;
const sessionTools = new Set(['poki_mcp_status', 'list_devices']);
const conflictText = conflict => `This client asks for approval mode ${conflict.requested} (POKI_MCP_APPROVAL_MODE), but the running Poki MCP service (pid ${conflict.pid}) uses ${conflict.running}, set by its own POKI_MCP_APPROVAL_MODE.`;
const refusal = conflict => `${conflictText(conflict)} Device tools are refused so they do not run under the weaker mode. Stop that service (kill ${conflict.pid}); the next call starts one with this client's mode.`;
// Reaches the daemon named in mcp.json. With start (a tool call only), also starts or replaces it.
async function connectDaemon({ start }) {
  const previous = endpoint;
  if (start && autostart) endpoint = await ensureDaemon();
  else {
    const running = await runningDaemon().catch(() => null);
    if (!running?.info) throw unavailable();
    const reason = daemonUpdateReason(running.info);
    if (reason) throw new Error(`The running Poki MCP (pid ${running.info.pid}) needs an update (${reason}). Restart the daemon from the updated installation.`);
    endpoint = { ...running.endpoint, info: running.info };
  }
  // A new daemon (a new address or token: a restarted one may get its old pid back, in a container)
  // starts a new stream.
  if (!sameDaemon(endpoint, previous)) { stream = randomUUID(); sequence = 0; }
  // per-session: the service has no mode of its own and applies this client's.
  const daemonMode = endpoint.info?.approval_mode === 'per-session' ? undefined : endpoint.info?.approval_mode;
  modeConflict = requestedMode && daemonMode && daemonMode !== requestedMode ? { requested: requestedMode, running: daemonMode, pid: endpoint.info.pid, stricter: stricterApproval(requestedMode, daemonMode) } : undefined;
}
// Requests refused together reconnect once, and are sent again in the order they were refused; calls
// made meanwhile wait behind them.
let reconnecting;
async function reconnect(start, failed) {
  while (reconnecting) await reconnecting.catch(() => {});
  if (endpoint && endpoint !== failed) return;
  reconnecting = connectDaemon({ start });
  try { await reconnecting; } finally { reconnecting = undefined; }
}
const toolCall = init => {
  if (init?.method !== 'POST' || typeof init.body !== 'string') return undefined;
  try { const message = JSON.parse(init.body); return message?.method === 'tools/call' ? message : undefined; } catch { return undefined; }
};
// A 401 or a refused connection means the daemon never ran the request, so sending it once more cannot
// repeat anything on the device: a restarted daemon has a new token and port. Only a tool call starts
// a daemon that is gone; the client's own requests (its background stream, closing) fail instead. Any
// other lost connection can repeat input, so that one is reported and not sent again.
async function request(path, init) {
  const call = toolCall(init);
  while (reconnecting) await reconnecting.catch(() => {});
  if (!endpoint) await reconnect(Boolean(call), undefined);
  const attempt = async () => {
    const to = endpoint;
    let body = init?.body;
    // Checked at every send, against the daemon this send goes to: a call made again after a restart,
    // a replacement for an outdated daemon or a refused connection may reach one with a weaker mode.
    if (call && modeConflict?.stricter && !sessionTools.has(call.params?.name)) throw new Error(refusal(modeConflict));
    if (call) {
      const meta = call.params._meta ??= {};
      if (meta['poki/order']?.stream !== stream) meta['poki/order'] = nextOrder();
      body = JSON.stringify(call);
    }
    try {
      const response = await send(path, { ...init, body }, to);
      if (response.status !== 401 && response.status !== 421) return { response: call ? watchStream(response, call) : response };
      await response.body?.cancel();
      return { retry: to, status: response.status };
    } catch (error) {
      if (!refused(error)) throw lost(error);
      return { retry: to };
    }
  };
  const first = await attempt();
  if (first.response) return first.response;
  await reconnect(Boolean(call), first.retry);
  const second = await attempt();
  if (second.response) return second.response;
  if (second.status === 421) throw new Error(`The Poki MCP service at ${endpoint.url} is not the one ${endpointFile} names. Retry the call.`);
  if (second.status === 401) throw new Error(`The running Poki MCP rejected the token in ${endpointFile}. Stop it; the next call starts it again.`);
  throw call ? new Error(`Poki MCP (pid ${endpoint.pid}) refused the connection. Retry the call.`) : unavailable();
}
// A tool call that may ask the person something is answered on a stream (daemon.mjs), whose headers
// come long before the result. When that stream ends without the result, the daemon is gone: the call
// fails now instead of waiting for its timeout.
const lostCalls = new Map();
const lostMessage = 'The connection to Poki MCP was lost during this call. The device may already have acted, so look at the screen before retrying.';
function watchStream(response, call) {
  const lost = lostCalls.get(call.params?._meta?.['poki/request_id']);
  if (!lost || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) return response;
  const reader = response.body.getReader(), decoder = new TextDecoder();
  // The questions asked on this stream, by id: the ones this call is waiting on.
  let buffered = '', answered = false;
  const asked = new Set();
  const look = text => {
    buffered += text;
    const events = buffered.split(/\r?\n\r?\n/);
    buffered = events.pop();
    for (const event of events) {
      const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
      try {
        const message = JSON.parse(data);
        if (message?.id === call.id && ('result' in message || 'error' in message)) answered = true;
        if (message?.method === 'elicitation/create' && message.id !== undefined) asked.add(message.id);
      } catch {}
    }
  };
  // The call's questions go with it: they are withdrawn from the client too.
  const gone = () => {
    if (answered) return;
    lost.abort(lostMessage);
    for (const id of asked) relays.get(id)?.abort(lostMessage);
  };
  const body = new ReadableStream({
    async pull(controller) {
      let chunk;
      try { chunk = await reader.read(); } catch (error) { gone(); controller.error(error); return; }
      if (chunk.done) { look(decoder.decode()); gone(); controller.close(); return; }
      look(decoder.decode(chunk.value, { stream: true }));
      controller.enqueue(chunk.value);
    },
    cancel: reason => reader.cancel(reason),
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
// Closing a session, cancelling a call and the heartbeat are sent once, to the daemon this shim knows:
// when that one is gone there is nothing to close, cancel or keep, and starting a new daemon for it
// would be wasted.
const controls = new Set();
const control = (path, extra = {}) => {
  if (!endpoint) return Promise.resolve();
  const result = send(path, { method: 'POST', headers: extra, signal: AbortSignal.timeout(35000) }).then(response => response.body?.cancel());
  controls.add(result); result.finally(() => controls.delete(result)).catch(() => {});
  return result;
};
let remote, connected, beating;
const heartbeat = setInterval(() => {
  if (!connected || !endpoint || beating) return;
  beating = send('/session/heartbeat', { method: 'POST', signal: AbortSignal.timeout(Math.max(5000, heartbeatMs)) })
    .then(response => response.body?.cancel(), () => {}).finally(() => { beating = undefined; });
}, heartbeatMs);
heartbeat.unref();
// The daemon asks the person through this shim's client, which passes each question on to the real
// client and its answer back. The shim's client declares elicitation only when the real client did,
// so it connects after the real client's initialize.
// relays: the questions being relayed, by the daemon's id for each.
const relayTimeoutMs = 3700000, relays = new Map();
const connectClient = start => (async () => {
  const elicits = realElicitation() === true;
  const client = new Client({ name: 'poki-mcp-bridge', version }, elicits ? { capabilities: { elicitation: { form: {} } } } : {});
  if (elicits) client.setRequestHandler('elicitation/create', async (request, ctx) => {
    const relay = new AbortController();
    relays.set(ctx.mcpReq.id, relay);
    try { return await server.server.request({ method: 'elicitation/create', params: request.params }, { signal: AbortSignal.any([ctx.mcpReq.signal, relay.signal]), timeout: relayTimeoutMs }); }
    finally { relays.delete(ctx.mcpReq.id); }
  });
  await reconnect(start, endpoint);
  await client.connect(new StreamableHTTPClientTransport(endpoint.url, { fetch: (input, init) => request(new URL(input).pathname, init) }));
  return connected = client;
})().catch(error => { remote = undefined; throw error; });
// Connected on the first call (or to a daemon already running while tools are listed), so listing
// tools never starts a daemon.
async function remoteClient(start) {
  try { return await (remote ??= connectClient(start)); }
  catch (error) { if (!start) throw error; return await (remote ??= connectClient(true)); }
}

// The name the MCP client introduced itself with, once its initialize reached this shim.
const clientName = () => { try { return server.server?.getClientVersion?.()?.name; } catch { return undefined; } };
// Whether the real client declared form elicitation in its initialize; undefined before that.
const realElicitation = () => { try { const capabilities = server.server?.getClientCapabilities?.(); return capabilities ? formElicitation(capabilities) : undefined; } catch { return undefined; } };
const server = createServer(async (name, args, extra) => {
  // An approval mode this client asks for but that is not one: nothing runs under a guessed one.
  if (modeError) return { isError: true, content: [{ type: 'text', text: modeError }] };
  const id = randomUUID();
  const cancel = () => { if (endpoint) void control('/request/cancel', { 'x-poki-request': id }).catch(() => {}); };
  extra.signal.addEventListener('abort', cancel, { once: true });
  const lost = new AbortController();
  lostCalls.set(id, lost);
  try {
    extra.signal.throwIfAborted();
    const client = await remoteClient(true);
    const call = () => client.callTool({ name, arguments: args, _meta: { 'poki/request_id': id } }, { timeout: 3700000, signal: AbortSignal.any([extra.signal, lost.signal]) });
    let result = await call();
    // A service this kind of shim started, refusing the call before it touched a device because its
    // files changed (an update): replace it, as a new shim would, and send the call once more.
    if (result.isError && result._meta?.stale_code === 'auto') {
      try { await reconnect(true, endpoint); }
      catch (error) { return { isError: true, content: [{ type: 'text', text: error.message }] }; }
      result = await call();
    }
    if (modeConflict && name === 'poki_mcp_status') result = { ...result, content: [...(result.content ?? []), { type: 'text', text: `${conflictText(modeConflict)} The service's mode applies${modeConflict.stricter ? '; device tools are refused until it is restarted' : ''}.` }] };
    return result;
  } catch (error) {
    if (lost.signal.aborted) return { isError: true, content: [{ type: 'text', text: lostMessage }] };
    throw error;
  } finally { extra.signal.removeEventListener('abort', cancel); lostCalls.delete(id); }
});
// Once the real client has initialized (so its capabilities are known), a current daemon that already
// runs is reached, while the client is still listing tools, so its first call does not wait for that.
// None is started here: listing tools never starts one.
server.server.oninitialized = () => {
  void runningDaemon().then(running => {
    if (running?.info && !daemonUpdateReason(running.info)) return remoteClient(false);
  }).catch(() => {});
};
const transport = new StdioServerTransport();
await server.connect(transport);
let stopping;
function stop() {
  return stopping ??= (async () => {
    clearInterval(heartbeat);
    // A shim that never reached a daemon has no session to close, and must not start one to close it.
    if (connected) await control('/session/close').catch(() => {});
    await Promise.allSettled([...controls]);
    await server.close(); await connected?.close().catch(() => {});
    // A first call still waiting for a daemon to start must not keep this process alive.
    setTimeout(() => process.exit(0), 1000).unref();
  })();
}
process.stdin.once('end', () => { void stop(); });
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
