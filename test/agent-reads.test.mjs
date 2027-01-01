import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, value } from './fixture.mjs';

// Each accessibility read of a phone over Wi-Fi costs about a second, so a tool reads the screen
// once before its input: the read it compares the input's effect with is also the one its target
// is found on. Counts are of the helper's ax_tree requests, per call, on a screen that does not move.
const inputs = new Set(['tap', 'drag', 'type_text', 'key', 'launch_app']);
async function reads(f, call) {
  const start = (await f.events()).length;
  const result = await call();
  const ops = (await f.events()).slice(start).filter(event => event.op).map(event => event.op);
  const first = ops.findIndex(op => inputs.has(op));
  return { result, ops, before: ops.slice(0, first).filter(op => op === 'ax_tree').length, after: ops.slice(first + 1).filter(op => op === 'ax_tree').length };
}

// A new MCP session has no recent input of its own, as an agent's call after its model has thought.
const fresh = async f => { const client = await f.connect(); return (name, args) => client.call(name, args); };

test('a single-target tool reads the screen once before its input, and its read-back is unchanged', async t => {
  const f = await fixture(t);
  const backButton = { role: 'Button', label: '设置', traits: 8724152321, frame: { x: 20, y: 62, width: 44, height: 44 } };
  await f.set({ elements: [backButton] });
  const back = await reads(f, async () => (await fresh(f))('go_back'));
  assert.deepEqual([back.before, back.ops.filter(op => inputs.has(op))], [1, ['drag']], JSON.stringify(back.ops));

  await f.set({});
  const tapText = await reads(f, async () => (await fresh(f))('tap_text', { text: 'First' }));
  assert.equal(tapText.before, 1, JSON.stringify(tapText.ops));
  // The read-back still reads until the screen holds still, and an unchanged one is confirmed
  // once more before it is believed: three reads, as before.
  assert.equal(tapText.after, 3, JSON.stringify(tapText.ops));
  assert.equal(value(tapText.result).screen_change, 'unchanged');
  assert.equal(tapText.result._meta.stop_reason, 'no_change');

  const alert = await reads(f, async () => (await fresh(f))('handle_alert', { button: 'First' }));
  assert.equal(alert.before, 1, JSON.stringify(alert.ops));

  await f.set({ field: '', focused: true });
  const aimed = await reads(f, async () => (await fresh(f))('fill', { x: 30, y: 50, text: 'hello' }));
  assert.deepEqual([aimed.before, aimed.ops.filter(op => inputs.has(op))], [1, ['type_text']], JSON.stringify(aimed.ops));
});

test('fill reads a field it must tap once to find it and once to see it hold still, not again to check its focus', async t => {
  const f = await fixture(t);
  await f.set({ field: '', focused: false });
  const filled = await reads(f, async () => (await fresh(f))('fill', { field: 'Name', text: 'hello' }));
  assert.notEqual(filled.result.isError, true, JSON.stringify(filled.result));
  // The field took focus from the tap; after it the focus is looked at anew.
  assert.equal(filled.before, 2, JSON.stringify(filled.ops));
  assert.deepEqual(filled.ops.filter(op => inputs.has(op)), ['tap', 'type_text']);
  assert.ok(filled.ops.indexOf('ax_tree', filled.ops.indexOf('tap')) < filled.ops.indexOf('type_text'), 'the focus after the tap was not read');
});

test('launch_app reads the app in front once and starts its read-back from that read', async t => {
  const f = await fixture(t);
  const launched = await reads(f, async () => (await fresh(f))('launch_app', { bundle_id: 'com.apple.Preferences' }));
  assert.notEqual(launched.result.isError, true, JSON.stringify(launched.result));
  assert.equal(value(launched.result).foreground_verified, true);
  // One read sees the app in front; one more shows it holding still.
  assert.equal(launched.after, 2, JSON.stringify(launched.ops));
  assert.ok(value(launched.result).screen.text.length > 0);
});

test('a read is reused only within its call and with no input since', async t => {
  const f = await fixture(t);
  const backButton = { role: 'Button', label: '设置', traits: 8724152321, frame: { x: 20, y: 62, width: 44, height: 44 } };
  await f.set({ elements: [backButton] });
  const call = await fresh(f);
  // The last read of one call (its read-back) does not stand in for the next call's.
  await call('get_foreground_app');
  const back = await reads(f, () => call('go_back'));
  assert.equal(back.before, 1, JSON.stringify(back.ops));
  const again = await reads(f, () => call('go_back'));
  assert.equal(again.before, 1, `a call reused the read before the last input: ${JSON.stringify(again.ops)}`);
});
