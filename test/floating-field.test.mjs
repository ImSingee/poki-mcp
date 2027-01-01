import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { clearPoint } from '../src/interaction.mjs';

// Frames read from Settings on a 440 x 956 iPhone simulator with iOS 27. Taps at y 865-889 did
// nothing and y 890 focused the field, although accessibility reports the rows there as ordinary.
const size = { width: 440, height: 956 };
const field = { role: 'SearchField', value: 'Search', frame: { x: 28, y: 890, width: 384, height: 28 } };
const rowAt = y => ({ role: 'Button', label: 'General', frame: { x: 20, y, width: 400, height: 52 } });

test('a row is touched where the floating search field does not take the tap', () => {
  const aim = (element, others = [field]) => clearPoint(element, [element, ...others], size);
  assert.deepEqual(aim(rowAt(807)), { x: 220, y: 833 }, 'a row above the bar keeps its centre');
  const partly = aim(rowAt(844));
  assert.ok(partly.y > 844 && partly.y < 865, `y ${partly.y} is on the row and above the bar's reach`);
  assert.equal(aim(rowAt(880)), undefined, 'a covered row has no point to touch');
  assert.equal(aim(rowAt(862)), undefined, 'a centre at y 888 is above the field but still takes no touch');
  const chip = { role: 'Button', label: 'Yes', frame: { x: 40, y: 862, width: 60, height: 24 } };
  assert.deepEqual(aim(chip), { x: 70, y: 874 }, 'a control that ends above the field is still tapped');
  assert.deepEqual(aim(rowAt(844), []), { x: 220, y: 870 }, 'without a bar nothing moves');
  const simulator = { ...field, role: undefined, type: 'TextField' };
  assert.ok(aim(rowAt(844), [simulator]).y < 865, 'a simulator reports the search field as a text field');
});

test('a form row and the bar\'s own controls keep their centre', () => {
  const form = { role: 'Cell', label: 'Name', depth: 3, frame: { x: 0, y: 880, width: 440, height: 52 } };
  assert.deepEqual(clearPoint(form, [form, { ...field, depth: 4 }], size), { x: 220, y: 906 });
  const dictate = { role: 'Button', label: 'Dictate', frame: { x: 379, y: 893, width: 18, height: 22 } };
  assert.deepEqual(clearPoint(dictate, [field, dictate], size), { x: 388, y: 904 });
  const hiddenLabel = { role: 'StaticText', label: 'General', frame: { x: 60, y: 894, width: 60, height: 20 } };
  assert.equal(clearPoint(hiddenLabel, [hiddenLabel, field], size), undefined, 'a label of a row under the bar is not its control');
  assert.deepEqual(clearPoint(field, [field], size), { x: 220, y: 904 });
});

// The fixture phone is 100 x 200 points.
const bar = { role: 'SearchField', value: 'Search', frame: { x: 5, y: 165, width: 90, height: 20 } };
const row = y => ({ role: 'Button', label: 'General', frame: { x: 0, y, width: 100, height: 40 } });
const sent = async f => (await f.events()).filter(e => ['tap', 'drag'].includes(e.op));

test('tap_text taps the clear part of a row, and nothing when the field hides it', async t => {
  const f = await fixture(t);
  await f.set({ elements: [row(125), bar] });
  await f.call('tap_text', { text: 'General' });
  const [tap] = await sent(f);
  assert.equal(tap.request.y, Math.round(132 / 199 * 65535));

  const hidden = await fixture(t);
  await hidden.set({ elements: [row(155), bar] });
  const result = await hidden.call('tap_text', { text: 'General' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Nothing was tapped.*scroll/);
  assert.deepEqual(await sent(hidden), []);
});

test('scroll_to scrolls a hidden row clear, and still finds it at the end of the list', async t => {
  const f = await fixture(t);
  await f.set({ elements: [row(155), bar] });
  const result = await f.call('scroll_to', { text: 'General' });
  assert.notEqual(result.isError, true, result.content[0].text);
  assert.deepEqual((await sent(f)).map(e => e.op), ['drag']);
});

test('scroll_to goes on while a hidden row still moves, even when the same labels stay on screen', async t => {
  const f = await fixture(t);
  await f.set({ elements: [row(155), bar], afterInput: { elements: [row(150), bar] } });
  await f.call('scroll_to', { text: 'General' });
  assert.deepEqual((await sent(f)).map(e => e.op), ['drag', 'drag']);
});
