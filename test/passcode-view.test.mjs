// The passcode view (src/views/passcode.html) in a mock MCP Apps host: ext-apps' own AppBridge in
// the outer page, the view in a sandboxed srcdoc iframe without allow-same-origin (origin null, as
// in LobeHub), and a scripted Poki backend answering its tool calls. Passcodes are kept in memory
// here, so no run writes one to a state directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { readView } from '../src/views/index.mjs';

let chromium;
try { ({ chromium } = await import('playwright')); } catch {}
const browserReady = chromium && existsSync(chromium.executablePath());
// Skipped locally without Chromium; in CI a missing browser is a failure, never a silent skip.
const skip = !browserReady && !process.env.CI && 'Playwright Chromium is not installed (npx playwright install chromium)';

const bridgeBundle = skip ? '' : (await build({
  stdin: { contents: "export { AppBridge, PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-bridge';", resolveDir: process.cwd(), loader: 'js' },
  bundle: true, format: 'iife', globalName: 'MockHost', write: false, platform: 'browser',
})).outputFiles[0].text;
const viewHtml = skip ? '' : (await readView('ui://poki/passcode')).contents[0].text;

const hostPage = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font-family:sans-serif}iframe{border:0;width:100%;display:block}</style></head><body><div id="slot"></div>
<script>${bridgeBundle}</script>
<script>
  window.mount = async (toolInput, toolResult, context = {}) => {
    const slot = document.getElementById('slot');
    slot.replaceChildren();
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts allow-forms');
    frame.srcdoc = window.viewHtml;
    slot.append(frame);
    const bridge = new MockHost.AppBridge(null, { name: 'mock-host', version: '1' }, { serverTools: {} }, { hostContext: { theme: 'light', displayMode: 'inline', ...context } });
    bridge.oncalltool = params => window.hostCall(params.name, params.arguments ?? {});
    bridge.onsizechange = ({ height }) => { if (height) frame.style.height = height + 'px'; };
    bridge.oninitialized = () => { if (toolInput) bridge.sendToolInput({ arguments: toolInput }); if (toolResult) bridge.sendToolResult(toolResult); };
    await bridge.connect(new MockHost.PostMessageTransport(frame.contentWindow, frame.contentWindow));
  };
</script></body></html>`;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function backend({ delayMs = 0, saved = [] } = {}) {
  const calls = [];
  const store = new Set(saved);
  const devices = [
    { id: 'lab-iphone', name: 'Lab iPhone', kind: 'physical', connection: 'RemotePairing' },
    { id: 'desk-iphone', name: 'Desk iPhone', kind: 'physical', connection: 'USB' },
    { id: 'sim-1', name: 'iPhone 17 Simulator', kind: 'simulator' },
  ];
  const ok = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
  const handle = async (name, args) => {
    calls.push({ name, args });
    if (name === 'list_devices') return ok({ devices: devices.map(d => d.kind === 'physical' ? { ...d, passcode_saved: store.has(d.id) } : d) });
    if (name === 'passcode_set') {
      await delay(delayMs);
      if (!/^[ -~]{4,128}$/.test(args.passcode)) return { isError: true, content: [{ type: 'text', text: 'A passcode is 4 to 128 printable ASCII characters. Nothing was saved.' }], structuredContent: { reason: 'invalid_passcode' } };
      store.add(args.device);
      return ok({ saved: true });
    }
    if (name === 'passcode_clear') { await delay(delayMs); store.delete(args.device); return ok({ saved: false }); }
    return { isError: true, content: [{ type: 'text', text: `unexpected ${name}` }] };
  };
  return { calls, store, handle, count: name => calls.filter(c => c.name === name).length };
}

let shared;
test.after(() => shared?.then(browser => browser.close()));
async function open(t, { width = 640, height = 800, context, backendOptions } = {}) {
  const browser = await (shared ??= chromium.launch());
  const browserContext = await browser.newContext({ viewport: { width, height } });
  t.after(() => browserContext.close());
  const page = await browserContext.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  const server = backend(backendOptions);
  await page.exposeFunction('hostCall', (name, args) => server.handle(name, args));
  await page.setContent(hostPage);
  await page.evaluate(html => { window.viewHtml = html; }, viewHtml);
  const view = page.frameLocator('iframe');
  const frame = () => page.frames().find(f => f !== page.mainFrame());
  // What save_passcode sends: its arguments and its result.
  const mount = (device, result) => page.evaluate(([input, r, c]) => window.mount(input, r, c), [device ? { device } : {}, result ?? { content: [{ type: 'text', text: 'The passcode view is shown.' }], structuredContent: { ...(device ? { device } : {}), view: 'ui://poki/passcode' } }, context]);
  return { page, view, frame, server, mount, errors };
}

const until = async (predicate, ms = 8000) => {
  const deadline = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await delay(50);
  }
};
const checked = view => view.locator('input[name="device"]:checked').getAttribute('value');

test('the view lists the iPhones, preselects the one it was opened for, and saves its passcode without ever showing it', { skip, timeout: 60000 }, async t => {
  const { view, frame, server, mount, errors } = await open(t);
  await mount('desk-iphone');
  await view.locator('.device', { hasText: 'Desk iPhone' }).waitFor();
  // Only iPhones: no simulator. Each shows whether it has a saved passcode.
  assert.equal(await view.locator('.device').count(), 2);
  assert.equal(await view.locator('.device', { hasText: 'iPhone 17 Simulator' }).count(), 0);
  assert.equal(await view.locator('.device', { hasText: 'Lab iPhone' }).locator('.status').textContent(), 'No passcode saved');
  await until(async () => (await checked(view)) === 'desk-iphone');
  // One line says where it is kept and what it is for.
  assert.match(await view.locator('#about').textContent(), /plain text on the Poki computer.*enter_passcode/);
  const input = view.locator('#passcode');
  assert.equal(await input.getAttribute('type'), 'password');
  assert.equal(await input.getAttribute('autocomplete'), 'off');
  assert.equal(await view.locator('#saved').isVisible(), false);

  const passcode = 's3cret!PIN';
  await input.fill(passcode);
  await view.getByRole('button', { name: 'Save' }).click();
  await view.getByText('Passcode saved. The agent can unlock this iPhone with enter_passcode.').waitFor();
  assert.deepEqual(server.calls.find(c => c.name === 'passcode_set').args, { device: 'desk-iphone', passcode });
  // Saved: the input clears and goes, "Passcode saved" and Remove remain, and the list follows.
  assert.equal(await input.inputValue(), '');
  assert.equal(await view.locator('#set').isVisible(), false);
  await view.locator('#saved', { hasText: 'Passcode saved' }).waitFor();
  assert.equal(await view.getByRole('button', { name: 'Remove' }).isVisible(), true);
  assert.equal(await view.locator('.device', { hasText: 'Desk iPhone' }).locator('.status').textContent(), 'Passcode saved');
  // The value is nowhere in the page: not in the markup, not in an input, not in the view's state.
  const page = await frame().evaluate(() => document.documentElement.outerHTML + [...document.querySelectorAll('input')].map(i => i.value).join('|'));
  assert.ok(!page.includes(passcode), 'the passcode is nowhere in the page');
  assert.deepEqual(errors, []);
});

test('Remove asks for confirmation before it removes the passcode', { skip, timeout: 60000 }, async t => {
  const { view, server, mount } = await open(t, { backendOptions: { saved: ['lab-iphone'] } });
  await mount('lab-iphone');
  await view.locator('#saved', { hasText: 'Passcode saved' }).waitFor();
  assert.equal(await view.locator('#set').isVisible(), false, 'no input while one is saved');
  await view.getByRole('button', { name: 'Remove' }).click();
  await view.getByText('Remove the saved passcode? The agent can then no longer unlock this iPhone.').waitFor();
  assert.equal(server.count('passcode_clear'), 0, 'the first click only asks');
  // Keep goes back without removing anything.
  await view.getByRole('button', { name: 'Keep' }).click();
  await view.locator('#saved').waitFor();
  assert.equal(server.count('passcode_clear'), 0);
  await view.getByRole('button', { name: 'Remove' }).click();
  await view.getByRole('button', { name: 'Remove passcode' }).click();
  await view.getByText('Passcode removed.').waitFor();
  assert.deepEqual(server.calls.find(c => c.name === 'passcode_clear').args, { device: 'lab-iphone' });
  await view.locator('#passcode').waitFor();
  assert.equal(await view.locator('#saved').isVisible(), false);
  assert.equal(await view.locator('.device', { hasText: 'Lab iPhone' }).locator('.status').textContent(), 'No passcode saved');
});

test('choosing another iPhone clears the input, and a pending save stays with the iPhone it was typed for', { skip, timeout: 60000 }, async t => {
  const { view, server, mount, errors } = await open(t, { backendOptions: { delayMs: 1500 } });
  // Opened without a device: the first iPhone is chosen.
  await mount();
  await until(async () => (await checked(view)) === 'lab-iphone');
  await view.locator('#passcode').fill('typed-for-lab');
  await view.locator('.device', { hasText: 'Desk iPhone' }).click();
  await until(async () => (await checked(view)) === 'desk-iphone');
  assert.equal(await view.locator('#passcode').inputValue(), '', 'what was typed for Lab iPhone is gone');
  // A save for Desk iPhone, still pending when the person goes back to Lab iPhone.
  await view.locator('#passcode').fill('2468');
  await view.getByRole('button', { name: 'Save' }).click();
  assert.equal(await view.getByRole('button', { name: 'Save' }).isDisabled(), true, 'a second click sends nothing more');
  await until(() => server.count('passcode_set') === 1);
  await view.locator('.device', { hasText: 'Lab iPhone' }).click();
  assert.equal(await view.locator('#passcode').inputValue(), '');
  await until(() => server.store.has('desk-iphone'), 4000);
  await delay(200);
  // Lab iPhone does not claim it, and offers its own input; Desk iPhone shows it saved.
  assert.equal(await view.locator('#set').isVisible(), true);
  assert.equal(await view.getByRole('button', { name: 'Save' }).isDisabled(), false);
  assert.equal(await view.locator('.device', { hasText: 'Desk iPhone' }).locator('.status').textContent(), 'Passcode saved');
  assert.deepEqual(server.calls.filter(c => c.name === 'passcode_set').map(c => c.args.device), ['desk-iphone']);
  await view.locator('.device', { hasText: 'Desk iPhone' }).click();
  await view.locator('#saved').waitFor();
  assert.deepEqual(errors, []);
});

test('an invalid passcode is refused in the view, and the input is never echoed in an error', { skip, timeout: 60000 }, async t => {
  const { view, server, mount } = await open(t);
  await mount('lab-iphone');
  await view.locator('#passcode').waitFor();
  await view.locator('#passcode').fill('zq9');
  await view.getByRole('button', { name: 'Save' }).click();
  await view.getByText('A passcode is 4 to 128 printable ASCII characters.').waitFor();
  assert.equal(server.count('passcode_set'), 0);
  assert.ok(!(await view.locator('#error').textContent()).includes('zq9'));
  // Typed again correctly, it saves.
  await view.locator('#passcode').fill('zq90');
  await view.getByRole('button', { name: 'Save' }).click();
  await view.locator('#saved').waitFor();
  assert.equal(await view.locator('#error').isVisible(), false, 'the error goes once it saved');
});

test('the view fits a phone-width inline frame in the dark theme', { skip, timeout: 60000 }, async t => {
  const { page, view, frame, mount } = await open(t, { width: 360, height: 700, context: { theme: 'dark' } });
  await mount('lab-iphone');
  await view.locator('#passcode').waitFor();
  const layout = await frame().evaluate(() => ({
    scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth,
    buttonsInside: [...document.querySelectorAll('button')].filter(b => b.offsetParent).every(b => b.getBoundingClientRect().right <= document.documentElement.clientWidth + 0.5),
    theme: document.documentElement.dataset.theme ?? document.documentElement.style.colorScheme,
  }));
  assert.ok(layout.scroll <= layout.width, JSON.stringify(layout));
  assert.ok(layout.buttonsInside, JSON.stringify(layout));
  assert.match(layout.theme, /dark/);
  await page.screenshot({ path: process.env.POKI_VIEW_SCREENSHOT ?? '/dev/null', fullPage: true }).catch(() => {});
});
