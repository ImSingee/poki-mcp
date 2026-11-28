// The iPhone passcodes a person saves in the screen panel: one plain-text file per device at
// <state>/passcodes/<device id>, written atomically. Saving one is the authorization for
// enter_passcode to type it on the lock screen later, so no approval asks again. Linux is the
// main target, so there is no keychain: the file is plain text, mode 0600 in a 0700 directory.
// A passcode never appears in a tool reply, an error, or a log.
import { mkdir, readFile, writeFile, rename, chmod, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { stateDir as defaultStateDir } from './config.mjs';
import { validId } from './pairing/registry.mjs';

export const noPasscodeMessage = 'No passcode is saved for this iPhone, so nothing was entered. Ask the person to save one in the screen panel (show_screen), or to unlock the iPhone themselves.';

export const validPasscode = passcode => typeof passcode === 'string' && /^[ -~]{4,128}$/.test(passcode);

const directory = (stateDir = defaultStateDir) => join(stateDir, 'passcodes');
// Only a real device id (a udid) names a file; other device forms (a WebDriverAgent address) can
// never hold a passcode, and their characters would not be a safe file name.
const file = (id, stateDir = defaultStateDir) => validId(id) ? join(directory(stateDir), id) : undefined;

export async function savePasscode(id, passcode, { stateDir = defaultStateDir } = {}) {
  if (!validPasscode(passcode)) throw new Error('A passcode is 4 to 128 printable ASCII characters.');
  const target = file(id, stateDir);
  if (!target) throw new Error(`Invalid device id ${JSON.stringify(id)}.`);
  await mkdir(directory(stateDir), { recursive: true, mode: 0o700 });
  await chmod(directory(stateDir), 0o700);
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, passcode, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, target);
}

export async function readPasscode(id, { stateDir = defaultStateDir } = {}) {
  const target = file(id, stateDir);
  if (!target) return undefined;
  const saved = await readFile(target, 'utf8').catch(() => undefined);
  return saved !== undefined && validPasscode(saved) ? saved : undefined;
}

export const hasPasscode = async (id, options) => (await readPasscode(id, options)) !== undefined;

export async function removePasscode(id, { stateDir = defaultStateDir } = {}) {
  const target = file(id, stateDir);
  if (target) await unlink(target).catch(() => {});
}
