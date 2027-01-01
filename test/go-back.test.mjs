import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, value } from './fixture.mjs';

// iOS 27 marks navigation back buttons with the private trait bit 1 << 27; their label is the
// previous page's title (here 设置), so a text match never finds them. 8724152321 has bits 0, 27
// and 33 set, as seen on a real iPhone; 8589934657 is an ordinary Settings row button.
const backButton = { role: 'Button', label: '设置', traits: 8724152321, frame: { x: 20, y: 62, width: 44, height: 44 } };
const row = { role: 'Button', label: '无线局域网', traits: 8589934657, frame: { x: 0, y: 120, width: 100, height: 20 } };
const touches = async f => (await f.events()).filter(e => ['tap', 'drag'].includes(e.op));
const hid = (value, size) => Math.round(value / (size - 1) * 65535);
// The fixture phone is 100 x 200 points. A banner covers the top, so the swipe stays at mid-height.
const assertSwipe = (sent, { from, to }) => {
  assert.deepEqual(sent.map(e => e.op), ['drag'], 'one swipe and no tap, which a notification banner could take');
  const { x1, y1, x2, y2 } = sent[0].request;
  assert.deepEqual({ x1, y1, x2, y2 }, { x1: hid(from, 100), y1: hid(100, 200), x2: hid(to, 100), y2: hid(100, 200) });
};
const fromLeft = { from: 1, to: 80 }, fromRight = { from: 98, to: 20 };

test('go_back swipes from the left edge and never taps the back button', async t => {
  for (const [name, elements] of Object.entries({
    'the back-button trait': [backButton, row],
    'a Back label': [{ ...backButton, label: 'Back', traits: 0 }, row],
    'two back controls': [backButton, { ...backButton, frame: { ...backButton.frame, x: 30 } }, row],
    'no back control': [row],
  })) await t.test(name, async t => {
    const f = await fixture(t);
    await f.set({ elements });
    await f.call('go_back');
    assertSwipe(await touches(f), fromLeft);
  });
});

test('go_back swipes from the right edge in a right-to-left layout', async t => {
  const mirrored = await fixture(t);
  await mirrored.set({ elements: [{ ...backButton, frame: { ...backButton.frame, x: 54, width: 44 } }, row] });
  await mirrored.call('go_back');
  assertSwipe(await touches(mirrored), fromRight);

  // The back button of a split view's right column is near the middle, and that layout is not mirrored.
  const split = await fixture(t);
  await split.set({ elements: [{ ...backButton, frame: { ...backButton.frame, x: 50, width: 20 } }, row] });
  await split.call('go_back');
  assertSwipe(await touches(split), fromLeft);
});

test('a go_back that changed nothing says where the back control is, and warns about a banner', async t => {
  const f = await fixture(t);
  await f.set({ elements: [backButton, row] });
  const result = value(await f.call('go_back'));
  assert.equal(result.screen_change, 'unchanged');
  assert.match(result.instruction, /Nothing was tapped/);
  assert.match(result.instruction, /labelled "设置" is at x 42, y 84/);
  assert.match(result.instruction, /notification banner/);
  assert.equal((await touches(f)).length, 1);

  await f.set({ elements: [row] });
  assert.match(value(await f.call('go_back')).instruction, /Close, Cancel or Done/);
});

test('a batch holds back coordinate taps after a go_back that changed nothing', async t => {
  const f = await fixture(t);
  await f.set({ elements: [backButton, row] });
  const result = await f.call('batch_commands', { commands: [{ tool: 'go_back', arguments: {} }, { tool: 'tap', arguments: { x: 50, y: 130 } }] });
  const summary = JSON.parse(result.content.at(-1).text);
  assert.equal(summary.stop_reason, 'no_change');
  assert.match(summary.next, /follow the instruction in step 1's result/);
  assertSwipe(await touches(f), fromLeft);
});
