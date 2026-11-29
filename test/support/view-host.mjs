#!/usr/bin/env node
// A mock MCP Apps host for Poki's views, for trying them in a browser and for acceptance runs:
// ext-apps' own AppBridge in the page, each view in a sandboxed srcdoc iframe without
// allow-same-origin (origin null, as in LobeHub), and every resources/read and tools/call sent to a
// real Poki stdio server (src/stdio.mjs) through MCP.
//
//   node test/support/view-host.mjs [--port 4790] [--stub [--two-phones]] [--view pairing|screen|passcode]
//   GET /calls lists every tools/call with its time, its source (agent, view, direct) and the job state.
//   With --stub --view screen, "iPhone screen goes still" stops the stand-in's frames on a live
//   session (no status), "iPhone stream drops" takes the stand-in phone's media session down
//   behind its open subscription (and brings it back), and "iPhone stops answering input" holds
//   every input's answer back for 20 seconds.
// "Hide view" hides the mounted view with display:none, as LobeHub does with a side-panel tab not shown.
//
// --stub runs Poki from a temporary copy of this checkout with a stand-in poki-native
// (test/support/pairing-native.mjs) and one iPhone already paired, so pairing can be walked through
// without an iPhone: the page's "iPhone accepts the PIN" button plays the phone's part.
// --view screen opens the screen panel (show_screen) instead; with --stub the paired iPhone sends
// the sample stream in native/bridge/tests/fixtures, and its taps are logged to commands.jsonl.
// --view passcode opens the passcode view (save_passcode); with --stub it is opened for Lab iPhone,
// and a passcode saved there lands in the stub copy's state/passcodes/.
// --two-phones (with --stub) pairs a second iPhone, Desk iPhone, for choosing another phone in a view.
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtemp, cp, mkdir, writeFile, readFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { root } from '../../src/config.mjs';
import { pairingNative } from './pairing-native.mjs';

const { values: options } = parseArgs({ options: { port: { type: 'string', default: '4790' }, stub: { type: 'boolean', default: false }, view: { type: 'string', default: 'pairing' }, 'two-phones': { type: 'boolean', default: false } } });
const shown = { pairing: { uri: 'ui://poki/pairing', tool: 'pair_device', args: {}, displayMode: 'inline' }, screen: { uri: 'ui://poki/screen', tool: 'show_screen', args: options.stub ? { device: 'lab-iphone' } : {}, displayMode: 'fullscreen' },
  passcode: { uri: 'ui://poki/passcode', tool: 'save_passcode', args: options.stub ? { device: 'lab-iphone' } : {}, displayMode: 'inline' } }[options.view];
if (!shown) throw new Error('--view is pairing, screen or passcode.');

let pokiRoot = root, env = { ...process.env }, stubDir;
if (options.stub) {
  stubDir = await mkdtemp(join(tmpdir(), 'poki-view-host-'));
  await cp(join(root, 'src'), join(stubDir, 'src'), { recursive: true });
  await cp(join(root, 'package.json'), join(stubDir, 'package.json'));
  await symlink(join(root, 'node_modules'), join(stubDir, 'node_modules'));
  for (const directory of ['build', 'bin', 'state/remote/lab-iphone', 'state/remote/desk-iphone', 'ddi']) await mkdir(join(stubDir, directory), { recursive: true });
  await writeFile(join(stubDir, 'build/poki-native'), pairingNative, { mode: 0o755 });
  // No simulators and no USB device: only the wireless ones.
  await writeFile(join(stubDir, 'bin/xcrun'), '#!/bin/sh\necho \'{"devices":{}}\'\n', { mode: 0o755 });
  await writeFile(join(stubDir, 'ddi/BuildManifest.plist'), 'stub');
  // No USB device: pairingNative answers --list-usb from this state.
  await writeFile(join(stubDir, 'fixture.json'), JSON.stringify({ simulatorOnly: true }));
  await writeFile(join(stubDir, 'commands.jsonl'), '');
  await writeFile(join(stubDir, 'pairing.json'), JSON.stringify({
    pairHost: [{ event: 'advertising', port: 53124 }, { event: 'connected', peer: '192.0.2.27' }, { event: 'pin', pin: '482916' }, { await: 'accept' },
      { event: 'paired', device: { udid: 'new-iphone', name: 'New iPhone', model: 'iPhone17,1' }, peer: '192.0.2.27' }],
    names: { 'lab-iphone': 'Lab iPhone', 'desk-iphone': 'Desk iPhone', 'new-iphone': 'New iPhone' },
    // Long enough to see the view's "Preparing developer services" step.
    remote: { installDelayMs: 4000, displayService: true, video: join(stubDir, 'video.json') },
  }));
  const { sampleFrames } = await import('../stream-fixture.mjs');
  await writeFile(join(stubDir, 'video.json'), JSON.stringify(sampleFrames().map(f => ({ key: f.key, config: f.config?.toString('base64'), data: f.data.toString('base64') }))));
  const labConfig = join(stubDir, 'state/remote/lab-iphone/config.json');
  await writeFile(labConfig, JSON.stringify({ id: 'lab-iphone', host: '192.0.2.10', port: 49152, pairing_file: join(stubDir, 'state/remote/lab-iphone/pairing.plist') }));
  const paired = [{ id: 'lab-iphone', name: 'Lab iPhone', config_path: labConfig }];
  if (options['two-phones']) {
    const deskConfig = join(stubDir, 'state/remote/desk-iphone/config.json');
    await writeFile(deskConfig, JSON.stringify({ id: 'desk-iphone', host: '192.0.2.11', port: 49152, pairing_file: join(stubDir, 'state/remote/desk-iphone/pairing.plist') }));
    paired.push({ id: 'desk-iphone', name: 'Desk iPhone', config_path: deskConfig });
  }
  await writeFile(join(stubDir, 'state/remote-devices.json'), JSON.stringify(paired));
  pokiRoot = stubDir;
  env = { ...env, HOME: stubDir, PATH: `${join(stubDir, 'bin')}:${process.env.PATH}`, POKI_MCP_STATE_DIR: join(stubDir, 'state'), POKI_NO_UPDATE_CHECK: '1',
    POKI_DDI_DIR: join(stubDir, 'ddi'), FIXTURE_STATE: join(stubDir, 'fixture.json'), FIXTURE_LOG: join(stubDir, 'commands.jsonl'), POKI_MCP_APPROVAL_MODE: 'host',
    // No STUN server: WebRTC uses this computer's host candidates, with no public server involved.
    POKI_STUN_URL: '',
    // The service the stdio server starts gets only the variables it needs; the stand-in needs these.
    POKI_DAEMON_ENV: 'FIXTURE_STATE,FIXTURE_LOG' };
}

const client = new Client({ name: 'poki-view-host', version: '1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(pokiRoot, 'src/stdio.mjs')], env, stderr: 'inherit' }));

const bridge = (await build({
  stdin: { contents: "export { AppBridge, PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-bridge';", resolveDir: root, loader: 'js' },
  bundle: true, format: 'iife', globalName: 'MockHost', write: false, platform: 'browser',
})).outputFiles[0].text;

const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Poki view host</title>
<style>
  body { margin: 0; font: 13px/1.4 system-ui, sans-serif; background: #eef0f3; color: #1c1f24; }
  header { position: sticky; top: 0; z-index: 1; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 8px 12px; background: #fff; border-bottom: 1px solid #d8dbe0; }
  header button, header select { font: inherit; padding: 4px 8px; }
  .chat { padding: 16px; display: grid; gap: 10px; justify-items: start; }
  .bubble { background: #fff; border: 1px solid #d8dbe0; border-radius: 10px; padding: 8px 12px; max-width: 100%; white-space: pre-wrap; }
  .frame { background: #fff; border-radius: 12px; overflow: hidden; border: 1px solid #d8dbe0; }
  iframe { border: 0; display: block; width: 100%; }
  #log { font: 11px ui-monospace, monospace; color: #555; padding: 0 16px 16px; white-space: pre-wrap; }
</style></head><body>
<header>
  <button id="call">Agent calls ${shown.tool}</button>
  <button id="remount" disabled>Remount view</button>
  <button id="unmount" disabled>Unmount view</button>
  <button id="hide" disabled>Hide view</button>
  ${options.stub ? '<button id="accept">iPhone accepts the PIN</button>' : ''}
  ${options.stub && options.view === 'screen' ? '<button id="still">iPhone screen goes still</button><button id="stream-down">iPhone stream drops</button><button id="input-hang">iPhone stops answering input</button>' : ''}
  <label>Width <select id="width"><option>360</option><option>520</option><option selected>760</option></select></label>
  <label>Theme <select id="theme"><option>light</option><option>dark</option></select></label>
</header>
<div class="chat"><div class="bubble" id="text">The tool's text result appears here.</div><div class="frame" id="slot"></div></div>
<div id="log"></div>
<script>${bridge}</script>
<script>
  const post = (path, body) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }).then(r => r.json());
  const redacted = args => Object.fromEntries(Object.entries(args).map(([key, value]) => [key, key === 'passcode' ? '<redacted>' : value]));
  let lastResult, viewHtml, bridge;
  const log = line => { document.getElementById('log').textContent = new Date().toISOString().slice(11, 19) + ' ' + line + '\\n' + document.getElementById('log').textContent; };
  async function mount() {
    const slot = document.getElementById('slot');
    slot.style.width = document.getElementById('width').value + 'px';
    slot.replaceChildren();
    viewHtml ??= (await post('/resource', { uri: ${JSON.stringify(shown.uri)} })).contents[0].text;
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts allow-forms');
    frame.srcdoc = viewHtml;
    slot.append(frame);
    const theme = document.getElementById('theme').value;
    bridge = new MockHost.AppBridge(null, { name: 'poki-view-host', version: '1' }, { serverTools: {} }, { hostContext: { theme, displayMode: ${JSON.stringify(shown.displayMode)}, platform: 'web', ...(${JSON.stringify(shown.displayMode)} === 'fullscreen' ? { containerDimensions: { height: 900, width: Number(document.getElementById('width').value) } } : {}) } });
    bridge.oncalltool = async params => { log('view → ' + params.name + ' ' + JSON.stringify(redacted(params.arguments ?? {}))); return post('/call', { ...params, source: 'view' }); };
    bridge.onsizechange = ({ height }) => { if (height) frame.style.height = height + 'px'; };
    bridge.oninitialized = () => { if (lastResult) { bridge.sendToolInput({ arguments: ${JSON.stringify(shown.args)} }); bridge.sendToolResult(lastResult); } };
    await bridge.connect(new MockHost.PostMessageTransport(frame.contentWindow, frame.contentWindow));
    document.getElementById('remount').disabled = document.getElementById('unmount').disabled = document.getElementById('hide').disabled = false;
  }
  document.getElementById('call').onclick = async () => {
    log('agent → ${shown.tool}');
    lastResult = await post('/call', { name: ${JSON.stringify(shown.tool)}, arguments: ${JSON.stringify(shown.args)}, source: 'agent' });
    document.getElementById('text').textContent = (lastResult.content ?? []).filter(b => b.type === 'text').map(b => b.text)[0] ?? '';
    await mount();
  };
  document.getElementById('remount').onclick = mount;
  document.getElementById('unmount').onclick = () => { document.getElementById('slot').replaceChildren(); document.getElementById('unmount').disabled = true; };
  // As LobeHub does with a side-panel tab that is not shown: the view stays mounted, display:none.
  document.getElementById('hide').onclick = () => {
    const slot = document.getElementById('slot'), hidden = slot.style.display !== 'none';
    slot.style.display = hidden ? 'none' : '';
    document.getElementById('hide').textContent = hidden ? 'Show view' : 'Hide view';
    log(hidden ? 'view hidden (still mounted)' : 'view shown');
  };
  document.getElementById('accept')?.addEventListener('click', async () => { await post('/stub/accept'); log('iPhone accepted the PIN'); });
  for (const [id, on, off] of [['still', 'iPhone screen moves again', 'iPhone screen goes still'], ['stream-down', 'iPhone stream comes back', 'iPhone stream drops'], ['input-hang', 'iPhone answers input again', 'iPhone stops answering input']]) {
    document.getElementById(id)?.addEventListener('click', async () => { const { value } = await post('/stub/' + id); document.getElementById(id).textContent = value ? on : off; log(id + ': ' + value); });
  }
  for (const id of ['width', 'theme']) document.getElementById(id).onchange = mount;
  window.mountView = mount;
</script></body></html>`;

// Every tools/call with its time (ms), who made it (agent, view, direct) and the job state it returned:
// GET /calls. A passcode never appears here, however a view or an agent sent it.
const calls = [];
const redacted = args => Object.fromEntries(Object.entries(args).map(([key, value]) => [key, key === 'passcode' ? '<redacted>' : value]));
const body = request => new Promise(resolve => { let data = ''; request.on('data', chunk => { data += chunk; }); request.on('end', () => resolve(data ? JSON.parse(data) : {})); });
const json = (response, value, status = 200) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value)); };
const server = http.createServer(async (request, response) => {
  try {
    if (request.method === 'GET' && request.url === '/') { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(page); return; }
    if (request.method === 'GET' && request.url === '/calls') return json(response, calls);
    if (request.method !== 'POST') { response.writeHead(404); response.end(); return; }
    const input = await body(request);
    if (request.url === '/call') {
      const entry = { at: new Date().toISOString(), source: input.source ?? 'direct', name: input.name, arguments: redacted(input.arguments ?? {}) };
      calls.push(entry);
      const result = await client.callTool({ name: input.name, arguments: input.arguments ?? {} });
      entry.ms = Date.parse(new Date().toISOString()) - Date.parse(entry.at);
      entry.state = result.structuredContent?.state ?? result.structuredContent?.job?.state;
      return json(response, result);
    }
    if (request.url === '/resource') return json(response, await client.readResource({ uri: input.uri }));
    if (request.url === '/stub/accept' && stubDir) { await writeFile(join(stubDir, 'accept'), ''); return json(response, { accepted: true }); }
    // The stand-in phone reads pairing.json on each tick and request, so a toggle takes effect at once.
    if (['/stub/still', '/stub/stream-down', '/stub/input-hang'].includes(request.url) && stubDir) {
      const file = join(stubDir, 'pairing.json'), config = JSON.parse(await readFile(file, 'utf8'));
      let value;
      if (request.url === '/stub/still') value = config.remote.stillScreen = !config.remote.stillScreen;
      else if (request.url === '/stub/stream-down') value = config.remote.streamDown = !config.remote.streamDown;
      else { config.remote.inputDelayMs = config.remote.inputDelayMs ? 0 : 20000; value = Boolean(config.remote.inputDelayMs); }
      await writeFile(file, JSON.stringify(config));
      return json(response, { value });
    }
    response.writeHead(404); response.end();
  } catch (error) { json(response, { isError: true, content: [{ type: 'text', text: error.message }] }, 500); }
});
server.listen(Number(options.port), '127.0.0.1', () => console.log(JSON.stringify({ event: 'ready', url: `http://127.0.0.1:${server.address().port}/`, stub: Boolean(stubDir), root: pokiRoot })));

// Processes still running from the stub copy: its automatic service and its stand-in helpers.
const leftovers = () => {
  try { return execFileSync('pgrep', ['-f', stubDir], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number).filter(pid => pid !== process.pid); }
  catch { return []; }
};

async function stop() {
  server.close();
  await client.close().catch(() => {});
  if (stubDir) {
    // The stdio server started an automatic service, which outlives it by design, and the service
    // started detached RemotePairing stand-ins. Everything from the stub copy has its path on the
    // command line.
    for (const pid of leftovers()) { try { process.kill(pid, 'SIGTERM'); } catch {} }
    for (let waited = 0; leftovers().length && waited < 5000; waited += 100) await new Promise(resolve => setTimeout(resolve, 100));
    for (const pid of leftovers()) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    const left = leftovers();
    console.log(JSON.stringify({ event: 'stopped', leftovers: left }));
    await rm(stubDir, { recursive: true, force: true });
    process.exit(left.length ? 1 : 0);
  }
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
