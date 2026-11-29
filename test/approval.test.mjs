import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer, connect } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fixture, value } from './fixture.mjs';
import { Session } from '../src/device.mjs';

// Every question Poki asks a person goes to the MCP client that made the call, as an MCP elicitation
// (elicitation/create). These tests drive the real stdio shim and daemon with an SDK client that
// answers those questions. The fixture's osascript and zenity stand-ins log {dialog: true} if anything
// starts them: nothing may.
const text = result => result.content.map(block => block.text ?? '').join('\n');
const accept = { action: 'accept', content: { confirm: true } };
const opens = async f => (await f.events()).filter(event => event.args?.includes('openurl')).length;
const dialogs = async f => (await f.events()).filter(event => event.dialog).length;
const until = async (predicate, what) => {
  const deadline = performance.now() + 10000;
  while (!(await predicate())) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
};
// A client whose answers are queued: an object is the result, a function gets the request's context.
async function asker(f, { env } = {}) {
  const asked = [], answers = [];
  const client = await f.connect(undefined, 'elicit-client', { env, elicitation: async (request, ctx) => {
    asked.push(request.params);
    const next = answers.shift() ?? { action: 'decline' };
    return typeof next === 'function' ? next(ctx) : next;
  } });
  return { client, asked, answer: (...next) => answers.push(...next) };
}
// An answer that never comes: it settles only when the question is withdrawn.
const withdrawnCount = { count: 0 };
const never = ctx => new Promise((_, reject) => ctx.mcpReq.signal.addEventListener('abort', () => { withdrawnCount.count++; reject(new Error('withdrawn')); }, { once: true }));

test('the approval mode is explicit when set, else ask for a client with elicitation and host without', async () => {
  const { configuredApproval, sessionApproval } = await import('../src/approval.mjs');
  assert.equal(configuredApproval(undefined), undefined);
  assert.equal(configuredApproval(''), undefined);
  assert.equal(configuredApproval(' ask '), 'ask');
  assert.equal(configuredApproval('ask-human'), 'ask');
  assert.equal(configuredApproval('allow'), 'allow');
  assert.throws(() => configuredApproval('hosts'), /not one of ask, host or allow/);
  assert.deepEqual(sessionApproval({ elicitation: true }), { mode: 'ask', source: 'default' });
  assert.deepEqual(sessionApproval({ elicitation: false }), { mode: 'host', source: 'default' });
  assert.deepEqual(sessionApproval({ requested: 'allow', elicitation: true }), { mode: 'allow', source: 'client' });
  assert.deepEqual(sessionApproval({ service: 'host', requested: 'ask', elicitation: true }), { mode: 'host', source: 'service' });
});

test('with a client that supports elicitation a gated tool asks it, and runs only after the person confirms', { timeout: 60000 }, async t => {
  const f = await fixture(t, { approvalMode: null, extraEnv: () => ({ POKI_MCP_APPROVAL_TIMEOUT_MS: '1500' }) });
  await f.set({ simulatorOnly: true, simulatorBooted: true });
  const { client, asked, answer } = await asker(f);
  const status = value(await client.call('poki_mcp_status'));
  assert.equal(status.approval_mode, 'ask-human');
  assert.equal(status.client_elicitation, true);
  assert.match(status.approval_mode_source, /default/);
  assert.match(status.approval_scope, /asks the person through this MCP client/);
  // The fixture's own client has no elicitation: its session is in host mode at the same time.
  const other = value(await f.call('poki_mcp_status'));
  assert.equal(other.approval_mode, 'host');
  assert.equal(other.client_elicitation, false);

  answer(accept);
  const opened = await client.call('open_url', { url: 'https://example.com' });
  assert.notEqual(opened.isError, true, text(opened));
  assert.deepEqual(value(opened).approval, { mode: 'ask-human', approved_by: 'human', asked_through: 'mcp-elicitation' });
  assert.equal(await opens(f), 1);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].message, 'Allow Poki to run open_url on Fixture Simulator (fixture-sim)? It will open https://example.com.');
  assert.deepEqual(asked[0].requestedSchema.required, ['confirm']);
  assert.equal(asked[0].requestedSchema.properties.confirm.type, 'boolean');

  const refused = async (reply, status, pattern) => {
    answer(reply);
    const result = await client.call('open_url', { url: 'https://example.org' });
    assert.equal(result.isError, true, `${status}: ${text(result)}`);
    assert.equal(value(result).executed, false);
    assert.equal(value(result).approval, status);
    assert.match(value(result).error, pattern);
    assert.match(value(result).error, /Nothing was done\.$/);
    assert.equal(await opens(f), 1, `${status}: nothing was opened`);
    return result;
  };
  await refused({ action: 'decline' }, 'declined', /declined open_url/);
  await refused({ action: 'cancel' }, 'cancelled', /dismissed the question about open_url/);
  await refused({ action: 'accept', content: { confirm: false } }, 'not_confirmed', /without ticking its confirm box/);
  await refused(() => { throw new Error('the form broke'); }, 'error', /could not ask about open_url.*the form broke/);
  // Nobody answers: the question is withdrawn from the client after the timeout.
  withdrawnCount.count = 0;
  const late = await refused(never, 'timeout', /Nobody answered the question about open_url within 2 s/);
  assert.equal(late._meta.stop_reason, 'timeout');
  await until(() => withdrawnCount.count === 1, 'the question to be withdrawn from the client');
  assert.equal(await dialogs(f), 0, 'no dialog program ran');
});

test('a gated step of batch_commands or run_code asks through the client, and a question pending when the call is cancelled is withdrawn', { timeout: 60000 }, async t => {
  const f = await fixture(t, { approvalMode: null });
  await f.set({ simulatorOnly: true, simulatorBooted: true });
  const { client, asked, answer } = await asker(f);
  answer(accept);
  const batch = await client.call('batch_commands', { commands: [{ tool: 'open_url', arguments: { url: 'https://example.com' } }] });
  assert.notEqual(batch.isError, true, text(batch));
  assert.equal(await opens(f), 1);
  answer(accept);
  const script = await client.call('run_code', { devices: ['fixture-sim'], code: `await tools.open_url({ device: 'fixture-sim', url: 'https://example.org' }); return 'opened';` });
  assert.match(text(script), /"result": "opened"/);
  assert.equal(await opens(f), 2);
  assert.equal(asked.length, 2);
  // Cancelled while it waits for the answer: refused as cancelled, and the client's form is withdrawn.
  withdrawnCount.count = 0;
  answer(never);
  const pending = client.call('open_url', { url: 'https://example.net' });
  await until(() => asked.length === 3, 'the question');
  assert.ok(value(await client.call('cancel_device', {})).stopped);
  const cancelled = await pending;
  assert.equal(cancelled.isError, true);
  assert.equal(cancelled._meta.stop_reason, 'cancelled');
  await until(() => withdrawnCount.count === 1, 'the question to be withdrawn from the client');
  assert.equal(await opens(f), 2, 'the cancelled open_url opened nothing');
  assert.equal(await dialogs(f), 0);
});

test('request_human_action asks through the client, and fails with the reason for a client without elicitation', { timeout: 60000 }, async t => {
  const f = await fixture(t, { approvalMode: null });
  await f.set({ simulatorOnly: true, simulatorBooted: true });
  const { client, asked, answer } = await asker(f);
  answer(accept);
  const done = await client.call('request_human_action', { reason: 'Unlock the phone' });
  assert.notEqual(done.isError, true, text(done));
  assert.equal(value(done).status, 'done');
  assert.equal(value(done).completed, true);
  assert.match(asked[0].message, /^Unlock the phone\n\nDevice: Fixture Simulator$/);
  answer({ action: 'decline' });
  const declined = await client.call('request_human_action', { reason: 'Unlock the phone' });
  assert.equal(declined.isError, true);
  assert.equal(value(declined).status, 'declined');
  answer(never);
  const late = await client.call('request_human_action', { reason: 'Unlock the phone', timeout_seconds: 0.5 });
  assert.equal(late.isError, true);
  assert.equal(value(late).status, 'timeout');
  const unsupported = await f.call('request_human_action', { reason: 'Unlock the phone' });
  assert.equal(unsupported.isError, true);
  assert.match(text(unsupported), /does not support elicitation.*Ask the user in the conversation/s);
  assert.equal(await dialogs(f), 0);
});

const gated = ['install_app', 'uninstall_app', 'open_url', 'get_clipboard', 'set_clipboard', 'download_app_container', 'build_and_run'];

// Host mode: Poki asks nothing; the client decides from the annotations. In it batch_commands and
// run_code refuse gated tools, since the client would only be asked about the wrapper.
async function checkHost(f, client = f.a) {
  await f.set({ simulatorOnly: true, simulatorBooted: true });
  const { tools } = await (await f.connect('all')).listTools();
  for (const name of gated) {
    const annotations = tools.find(tool => tool.name === name).annotations;
    assert.ok(annotations.destructiveHint === true || annotations.openWorldHint === true, `${name}: ${JSON.stringify(annotations)}`);
  }
  assert.equal(tools.find(tool => tool.name === 'tap').annotations.destructiveHint, undefined);
  assert.equal(tools.find(tool => tool.name === 'get_clipboard').annotations.readOnlyHint, false, 'a client that auto-runs read-only tools still asks about the clipboard');
  const call = (name, args = {}) => client.callTool({ name, arguments: name === 'run_code' ? args : { device: 'fixture-sim', ...args } });
  const status = value(await call('poki_mcp_status'));
  assert.equal(status.approval_mode, 'host');
  assert.match(status.approval_scope, /Poki asks nothing/);
  const opened = await call('open_url', { url: 'https://example.com' });
  assert.notEqual(opened.isError, true, text(opened));
  assert.deepEqual(value(opened).approval, { mode: 'host', approved_by: 'mcp-client' });
  const before = await opens(f);
  const batch = await call('batch_commands', { commands: [{ tool: 'tap', arguments: { x: 5, y: 5 } }, { tool: 'open_url', arguments: { url: 'https://example.org' } }] });
  assert.equal(batch.isError, true);
  assert.match(text(batch), /host approval mode/);
  assert.match(text(batch), /Nothing ran/);
  const through = await call('batch_commands', { stop_on_error: false, commands: [{ tool: 'open_url', arguments: { url: 'https://example.org' } }, { tool: 'set_clipboard', arguments: { text: 'x' } }] });
  assert.equal(through.isError, true);
  assert.match(text(through), /call open_url on its own/);
  const script = await call('run_code', { devices: ['fixture-sim'], code: `try { await tools.open_url({ device: 'fixture-sim', url: 'https://example.org' }); return 'opened'; } catch (error) { return String(error.message ?? error); }` });
  assert.doesNotMatch(text(script), /"result": "opened"/);
  assert.match(text(script), /host approval mode/);
  assert.equal(await opens(f), before, 'no URL was opened inside a batch or a script');
  assert.equal(await dialogs(f), 0, 'no dialog program ran');
}

test('by default a client without elicitation gets host mode: Poki asks nothing and the client decides', { timeout: 60000 }, async t => {
  await checkHost(await fixture(t, { approvalMode: null }));
});

test('an explicit host mode asks nothing, even a client with elicitation', { timeout: 60000 }, async t => {
  const f = await fixture(t, { approvalMode: 'host' });
  const { client, asked } = await asker(f);
  await checkHost(f, client);
  assert.equal(asked.length, 0);
  assert.match(value(await client.callTool({ name: 'poki_mcp_status', arguments: {} })).approval_mode_source, /POKI_MCP_APPROVAL_MODE of the Poki MCP service/);
});

test('an explicit ask mode refuses a gated tool for a client without elicitation, and says what to change', { timeout: 60000 }, async t => {
  const check = async (f, client) => {
    await f.set({ simulatorOnly: true, simulatorBooted: true });
    const result = await client.call('open_url', { url: 'https://example.com' });
    assert.equal(result.isError, true);
    assert.equal(value(result).approval, 'unsupported');
    assert.match(value(result).error, /open_url needs a person's approval \(approval mode ask\), but this MCP client does not support elicitation.*client that supports elicitation.*host.*allow.*Nothing was done\./s);
    assert.equal(await opens(f), 0);
    const status = value(await client.call('poki_mcp_status'));
    assert.equal(status.approval_mode, 'ask-human');
    assert.equal(status.client_elicitation, false);
    assert.match(status.approval_scope, /does not support elicitation, so they are refused/);
    assert.equal(await dialogs(f), 0);
    return status;
  };
  // Asked for by this client (poki mcp --approval-mode ask): only its own session.
  const f = await fixture(t, { approvalMode: null });
  const strict = await f.connect(undefined, 'strict', { env: { POKI_MCP_APPROVAL_MODE: 'ask' } });
  assert.match((await check(f, strict)).approval_mode_source, /this client/);
  assert.equal(value(await f.call('poki_mcp_status')).approval_mode, 'host', 'another client keeps its own default');
  // Set on the service (npm start with POKI_MCP_APPROVAL_MODE=ask): every session.
  const g = await fixture(t, { approvalMode: 'ask' });
  assert.match((await check(g, g.a)).approval_mode_source, /service/);
});

// A tool call that may ask is answered on a stream; when the daemon dies under it, the call fails at
// once and the question is withdrawn from the client, instead of waiting for the call's timeout.
test('a call waiting for an answer fails at once when the service dies, and its question is withdrawn', { timeout: 60000 }, async t => {
  const f = await fixture(t, { approvalMode: null });
  await f.set({ simulatorOnly: true, simulatorBooted: true });
  const { client, asked, answer } = await asker(f);
  withdrawnCount.count = 0;
  answer(never);
  const pending = client.call('open_url', { url: 'https://example.com' });
  await until(() => asked.length === 1, 'the question');
  await f.daemon.stop('SIGKILL');
  const started = performance.now();
  const lost = await pending;
  assert.equal(lost.isError, true);
  assert.match(text(lost), /connection to Poki MCP was lost/);
  assert.ok(performance.now() - started < 5000, 'the call failed at once');
  await until(() => withdrawnCount.count === 1, 'the question to be withdrawn from the client');
  assert.equal(await opens(f), 0);
});

// A bare elicitation: {} means form elicitation (the spec's rule from before modes), through the shim too.
test('a stdio client that declares elicitation as {} is asked', { timeout: 60000 }, async t => {
  const f = await fixture(t, { approvalMode: null });
  await f.set({ simulatorOnly: true, simulatorBooted: true });
  const asked = [];
  const client = new Client({ name: 'bare-elicitation', version: '1' }, { capabilities: { elicitation: {} } });
  client.setRequestHandler('elicitation/create', async request => { asked.push(request.params); return accept; });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(f.dir, 'src/stdio.mjs')], env: f.env }));
  t.after(() => client.close());
  const status = value(await client.callTool({ name: 'poki_mcp_status', arguments: {} }));
  assert.equal(status.client_elicitation, true);
  assert.equal(status.approval_mode, 'ask-human');
  const opened = await client.callTool({ name: 'open_url', arguments: { device: 'fixture-sim', url: 'https://example.com' } });
  assert.notEqual(opened.isError, true, text(opened));
  assert.equal(asked.length, 1);
});

// A typo in the approval mode a client asks for must not fall back to the default.
test('a client asking for an approval mode that is not one runs no tool', { timeout: 60000 }, async t => {
  const f = await fixture(t, { approvalMode: null });
  await f.set({ simulatorOnly: true, simulatorBooted: true });
  const client = await f.connect(undefined, 'typo', { env: { POKI_MCP_APPROVAL_MODE: 'ASK' } });
  for (const [name, args] of [['open_url', { url: 'https://example.com' }], ['tap', { x: 5, y: 5 }], ['poki_mcp_status', {}]]) {
    const result = await client.call(name, args);
    assert.equal(result.isError, true, name);
    assert.match(text(result), /POKI_MCP_APPROVAL_MODE=ASK is not one of ask, host or allow.*no tool runs/s, name);
  }
  assert.equal(await opens(f), 0);
});

// One call's stream failing (here its connection is cut by a proxy while the service keeps running)
// withdraws that call's question only: another call of the same client waiting on its own question
// still gets its answer and runs.
test('a call whose stream fails withdraws only its own question', { timeout: 60000 }, async t => {
  const f = await fixture(t, { approvalMode: null });
  await f.set({ twoPhones: true, label: 'Ready' });
  const entryFile = join(f.dir, 'state/mcp.json');
  const entry = JSON.parse(await readFile(entryFile, 'utf8'));
  // The proxy remembers, per connection, the text of the requests sent on it.
  const sockets = new Map();
  const proxy = createServer(socket => {
    const upstream = connect(entry.port, '127.0.0.1');
    sockets.set(socket, '');
    socket.on('data', chunk => { sockets.set(socket, sockets.get(socket) + chunk.toString('latin1')); upstream.write(chunk); });
    upstream.on('data', chunk => socket.write(chunk));
    const end = () => { socket.destroy(); upstream.destroy(); sockets.delete(socket); };
    socket.on('close', end); upstream.on('close', end); socket.on('error', end); upstream.on('error', end);
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const socket of sockets.keys()) socket.destroy(); proxy.close(); });
  const port = proxy.address().port;
  await writeFile(entryFile, JSON.stringify({ ...entry, url: `http://127.0.0.1:${port}/mcp`, port }));
  const asked = [], withdrawn = [];
  const client = await f.connect(undefined, 'two-questions', { elicitation: (request, ctx) => new Promise((resolve, reject) => {
    asked.push({ message: request.params.message, resolve });
    ctx.mcpReq.signal.addEventListener('abort', () => { withdrawn.push(request.params.message); reject(new Error('withdrawn')); }, { once: true });
  }) });
  const first = client.callTool({ name: 'request_human_action', arguments: { device: 'fixture-phone', reason: 'first question' } });
  await until(() => asked.length === 1, 'the first question');
  const second = client.callTool({ name: 'request_human_action', arguments: { device: 'fixture-phone-2', reason: 'second question' } });
  await until(() => asked.length === 2, 'the second question');
  const carrying = [...sockets].find(([, sent]) => sent.includes('first question'))?.[0];
  assert.ok(carrying, 'the first call\'s connection');
  carrying.destroy();
  const lost = await first;
  assert.equal(lost.isError, true);
  assert.match(text(lost), /connection to Poki MCP was lost/);
  await until(() => withdrawn.length === 1, 'the first question to be withdrawn');
  assert.match(withdrawn[0], /first question/);
  asked.find(question => /second question/.test(question.message)).resolve(accept);
  const done = await second;
  assert.notEqual(done.isError, true, text(done));
  assert.equal(value(done).status, 'done');
  assert.deepEqual(withdrawn.map(message => /first/.test(message)), [true], 'the second question was not withdrawn');
});

// A client connected straight to the service over HTTP (an npm start service) is asked the same way.
test('a client connected straight over HTTP is asked through elicitation too', { timeout: 60000 }, async t => {
  const f = await fixture(t, { approvalMode: null });
  await f.set({ simulatorOnly: true, simulatorBooted: true });
  const endpoint = JSON.parse(await readFile(join(f.dir, 'state/mcp.json'), 'utf8'));
  const asked = [];
  const client = new Client({ name: 'http-client', version: '1' }, { capabilities: { elicitation: {} } });
  client.setRequestHandler('elicitation/create', async request => { asked.push(request.params); return accept; });
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), { requestInit: { headers: { Authorization: `Bearer ${endpoint.token}`, 'x-poki-mcp-session': 'direct-http' } } }));
  t.after(() => client.close());
  assert.equal(value(await client.callTool({ name: 'poki_mcp_status', arguments: {} })).approval_mode, 'ask-human');
  const opened = await client.callTool({ name: 'open_url', arguments: { device: 'fixture-sim', url: 'https://example.com' } });
  assert.notEqual(opened.isError, true, text(opened));
  assert.equal(asked.length, 1);
  assert.equal(await opens(f), 1);
});

// The dispatch layer refuses a gated tool that is not a direct call in host mode on its own, whatever
// the caller checked before (batch_commands and run_code check first).
test('in host mode a gated tool dispatched other than directly is refused by the dispatch layer', async t => {
  const before = process.env.POKI_MCP_APPROVAL_MODE;
  process.env.POKI_MCP_APPROVAL_MODE = 'host';
  t.after(() => { if (before === undefined) delete process.env.POKI_MCP_APPROVAL_MODE; else process.env.POKI_MCP_APPROVAL_MODE = before; });
  const context = new Session().context('no-such-device');
  for (const tool of ['open_url', 'set_clipboard', 'install_app']) {
    const args = { open_url: { url: 'https://example.org' }, set_clipboard: { text: 'x' }, install_app: { path: '/tmp/none.ipa' } }[tool];
    const result = await context.dispatch(tool, args);
    assert.equal(result.isError, true, tool);
    assert.match(text(result), new RegExp(`call ${tool} on its own`));
  }
});
