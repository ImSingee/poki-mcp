import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, value } from './fixture.mjs';

// iOS 27 marks navigation back buttons with the private trait bit 1 << 27; their label is the
// previous page's title (here 设置), so a text match never finds them. 8724152321 has bits 0, 27
// and 33 set, as seen on a real iPhone; 8589934657 is an ordinary Settings row button.
const backButton = { role: 'Button', label: '设置', traits: 8724152321, frame: { x: 20, y: 62, width: 44, height: 44 } };
const row = { role: 'Button', label: '无线局域网', traits: 8589934657, frame: { x: 0, y: 120, width: 100, height: 20 } };
const tapAt = (x, y) => ({ x: Math.round(x / 99 * 65535), y: Math.round(y / 199 * 65535) });

test('go_back taps the element with the back-button trait, whatever its label', async t => {
  const f = await fixture(t);
  await f.set({ elements: [backButton, row] });
  await f.call('go_back');
  const sent = (await f.events()).filter(e => ['tap', 'drag'].includes(e.op));
  assert.deepEqual(sent.map(e => e.op), ['tap'], 'the trait wins over the edge swipe');
  assert.deepEqual({ x: sent[0].request.x, y: sent[0].request.y }, tapAt(42, 84), 'the back button\'s center');
});

test('go_back without the trait keeps the label match, then the edge swipe', async t => {
  // An ordinary button with the same label and place, but bit 27 clear: no tap, the screen edge is swiped.
  const unlabelled = await fixture(t);
  await unlabelled.set({ elements: [{ ...backButton, traits: 8589934657 }, row] });
  await unlabelled.call('go_back');
  assert.deepEqual((await unlabelled.events()).filter(e => ['tap', 'drag'].includes(e.op)).map(e => e.op), ['drag']);

  const labelled = await fixture(t);
  await labelled.set({ elements: [{ ...backButton, label: 'Back', traits: 0 }, row] });
  await labelled.call('go_back');
  const sent = (await labelled.events()).filter(e => ['tap', 'drag'].includes(e.op));
  assert.deepEqual(sent.map(e => e.op), ['tap'], 'a Back label still taps');
});

test('two elements with the back-button trait are not tapped', async t => {
  const f = await fixture(t);
  await f.set({ elements: [backButton, { ...backButton, frame: { ...backButton.frame, x: 30 } }, row] });
  await f.call('go_back');
  assert.deepEqual((await f.events()).filter(e => ['tap', 'drag'].includes(e.op)).map(e => e.op), ['drag']);
});
