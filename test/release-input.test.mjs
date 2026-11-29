import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';

const opsSince = async (f, start) => (await f.events()).slice(start).filter(event => event.op).map(event => event.op);

// The helper holds the phone's input session for INPUT_MEDIA_HOLD after the last input, so the
// agent's next call reuses it (native/bridge/src/remote.rs). The daemon no longer ends it after each
// call or group; it ends it when the session's work on the device ends, and before a recording.
test('calls and groups leave the input session to the helper, and ending the device work releases it', async t => {
  const f = await fixture(t);

  const beforeRead = (await f.events()).length;
  const shot = await f.call('take_screenshot');
  assert.notEqual(shot.isError, true, JSON.stringify(shot));
  assert.equal((await opsSince(f, beforeRead)).includes('release_input'), false, 'read-only observation must not send release_input');

  const beforeBatch = (await f.events()).length;
  const batch = await f.call('batch_commands', {
    verify: false,
    commands: [
      { tool: 'tap', arguments: { x: 10, y: 10 } },
      { tool: 'tap', arguments: { x: 20, y: 20 } },
    ],
  });
  assert.notEqual(batch.isError, true, JSON.stringify(batch));
  assert.deepEqual(await opsSince(f, beforeBatch), ['tap', 'tap', 'ax_tree'], 'a batch ended the input session the next call would reuse');

  const beforeTap = (await f.events()).length;
  const single = await f.call('tap', { x: 10, y: 10 });
  assert.notEqual(single.isError, true, JSON.stringify(single));
  const tapOps = await opsSince(f, beforeTap);
  assert.ok(tapOps.includes('tap'), `expected tap in ${JSON.stringify(tapOps)}`);
  assert.equal(tapOps.includes('release_input'), false, `a tap ended the input session: ${JSON.stringify(tapOps)}`);

  const beforeCode = (await f.events()).length;
  const scripted = await f.call('run_code', {
    code: `
      await tools.tap({ device: 'fixture-phone', x: 10, y: 10, verify: false });
      await tools.tap({ device: 'fixture-phone', x: 20, y: 20, verify: false });
      return { ok: true };
    `,
  });
  assert.notEqual(scripted.isError, true, JSON.stringify(scripted));
  assert.deepEqual(await opsSince(f, beforeCode), ['tap', 'tap']);

  // cancel_device ends this session's work on the phone: its input session goes at once.
  const beforeCancel = (await f.events()).length;
  const cancelled = await f.call('cancel_device', { device: 'fixture-phone' });
  assert.notEqual(cancelled.isError, true, JSON.stringify(cancelled));
  assert.deepEqual(await opsSince(f, beforeCancel), ['release_input']);
  // Nothing was sent since: a second cancel has no input session to end.
  const beforeSecond = (await f.events()).length;
  await f.call('cancel_device', { device: 'fixture-phone' });
  assert.deepEqual(await opsSince(f, beforeSecond), []);
});

test('a closed MCP session releases the input session it left', async t => {
  const f = await fixture(t);
  const client = await f.connect();
  const tapped = await client.call('tap', { x: 10, y: 10, verify: false });
  assert.notEqual(tapped.isError, true, JSON.stringify(tapped));
  const before = (await f.events()).length;
  await client.close();
  await f.until(log => log.split('\n').slice(before).some(line => line.includes('"op":"release_input"')));
});

test('CUA do reuses the input session across actions and leaves it to the helper', async t => {
  const f = await fixture(t, { toolsProfile: 'cua' });
  const looked = await f.call('look');
  assert.notEqual(looked.isError, true, JSON.stringify(looked));

  const beforeDo = (await f.events()).length;
  const acted = await f.call('do', {
    actions: [{ tap: [10, 10] }, { tap: [20, 20] }],
  });
  assert.notEqual(acted.isError, true, JSON.stringify(acted));
  const ops = await opsSince(f, beforeDo);
  const firstTap = ops.indexOf('tap');
  const secondTap = ops.indexOf('tap', firstTap + 1);
  assert.ok(firstTap >= 0 && secondTap > firstTap, `expected two taps in ${JSON.stringify(ops)}`);
  assert.equal(ops.includes('release_input'), false, `do ended the input session: ${JSON.stringify(ops)}`);
  assert.ok(ops.indexOf('ax_tree', secondTap) > secondTap, `expected a read after the actions, got ${JSON.stringify(ops)}`);
});
