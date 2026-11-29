// What a stand-in poki-native answers for --list-usb (the USB inventory), from FIXTURE_STATE as
// test/fixture.mjs's helper does: one USB phone, two with twoPhones, none with simulatorOnly, and no
// usbmuxd with usbmuxdDown. Tests that replace build/poki-native put this first in their program.
export const usbInventory = `if (process.argv[2] === '--list-usb') {
  const state = JSON.parse(process.getBuiltinModule('node:fs').readFileSync(process.env.FIXTURE_STATE, 'utf8'));
  const phones = state.simulatorOnly || state.usbmuxdDown ? [] : state.twoPhones ? ['fixture-phone', 'fixture-phone-2'] : ['fixture-phone'];
  console.log(JSON.stringify({ usbmuxd: !state.usbmuxdDown, devices: phones.map(id => ({ id, connection: 'USB' })) }));
  process.exit(0);
}
`;
