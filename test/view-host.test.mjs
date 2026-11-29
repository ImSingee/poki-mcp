import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { root } from '../src/config.mjs';

const running = path => { try { return execFileSync('pgrep', ['-f', path], { encoding: 'utf8' }).split('\n').filter(Boolean); } catch { return []; } };

// test/support/view-host.mjs --stub runs Poki from a temporary copy: its stdio server starts an
// automatic service, which starts detached RemotePairing stand-ins. Stopping the host stops them all.
test('the view host leaves no service or helper running after it stops', { timeout: 60000 }, async t => {
  const host = spawn(process.execPath, [join(root, 'test/support/view-host.mjs'), '--stub', '--view', 'passcode', '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  // A failed assertion must not leave the host (and its service) running.
  t.after(() => { if (host.exitCode === null) host.kill('SIGTERM'); });
  const lines = createInterface({ input: host.stdout });
  const ready = JSON.parse((await once(lines, 'line'))[0]);
  assert.equal(ready.event, 'ready');
  const call = (name, args = {}) => fetch(new URL('/call', ready.url), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, arguments: args }) }).then(r => r.json());
  // --view passcode: the page's agent button calls save_passcode.
  assert.match(await fetch(ready.url).then(r => r.text()), /Agent calls save_passcode/);
  // list_devices starts the automatic service, and it starts the pre-paired phone's helper.
  const listed = await call('list_devices');
  assert.ok(listed.structuredContent.devices.some(d => d.id === 'lab-iphone'), JSON.stringify(listed));
  assert.ok(running(ready.root).length >= 2, 'a service and a helper run from the stub copy');
  // A passcode the passcode view saves reaches the daemon, but the host's own call record never shows it.
  const passcode = 'v1ew-h0st!';
  const opened = await call('save_passcode', { device: 'lab-iphone' });
  assert.deepEqual(opened.structuredContent, { device: 'lab-iphone', passcode_saved: false, view: 'ui://poki/passcode' });
  assert.deepEqual((await call('passcode_set', { device: 'lab-iphone', passcode })).structuredContent, { saved: true });
  assert.equal((await call('list_devices')).structuredContent.devices.find(d => d.id === 'lab-iphone').passcode_saved, true);
  const recorded = await fetch(new URL('/calls', ready.url)).then(r => r.text());
  assert.ok(!recorded.includes(passcode), 'GET /calls never carries the passcode');
  assert.equal(JSON.parse(recorded).find(c => c.name === 'passcode_set').arguments.passcode, '<redacted>');
  assert.deepEqual((await call('passcode_clear', { device: 'lab-iphone' })).structuredContent, { saved: false });
  assert.equal((await call('list_devices')).structuredContent.devices.find(d => d.id === 'lab-iphone').passcode_saved, false);
  const exited = once(host, 'exit');
  host.kill('SIGTERM');
  const stopped = JSON.parse((await once(lines, 'line'))[0]);
  const [code] = await exited;
  assert.deepEqual(stopped, { event: 'stopped', leftovers: [] });
  assert.equal(code, 0);
  assert.deepEqual(running(ready.root), []);
});
