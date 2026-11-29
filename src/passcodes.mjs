// The iPhone passcodes a person saves in the passcode view (or with poki passcode set): one plain-text file per device at
// <state>/passcodes/<device id>, written atomically. Saving one is the authorization for
// enter_passcode to type it on the lock screen later, so no approval asks again. Linux is the
// main target, so there is no keychain: the file is plain text, mode 0600 in a 0700 directory.
// A passcode never appears in a tool reply, an error, or a log.
import { mkdir, readFile, writeFile, rename, chmod, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { stateDir as defaultStateDir } from './config.mjs';
import { validId } from './pairing/registry.mjs';

export const noPasscodeMessage = 'No passcode is saved for this iPhone, so nothing was entered. Call save_passcode so the person can save one in the passcode view, or ask them to unlock the iPhone themselves.';

export const validPasscode = passcode => typeof passcode === 'string' && /^[ -~]{4,128}$/.test(passcode);

const directory = (stateDir = defaultStateDir) => join(stateDir, 'passcodes');
// Only a real device id (a udid) names a file; other device forms (a WebDriverAgent address) can
// never hold a passcode, and their characters would not be a safe file name.
const file = (id, stateDir = defaultStateDir) => validId(id) ? join(directory(stateDir), id) : undefined;

// One change at a time per device: two saves (two panels, a double click) never interleave, and a
// removal never lands between a save's write and its rename.
const pending = new Map();
function serialized(id, change) {
  const run = (pending.get(id) ?? Promise.resolve()).catch(() => {}).then(change);
  const settled = run.catch(() => {});
  pending.set(id, settled);
  settled.then(() => { if (pending.get(id) === settled) pending.delete(id); });
  return run;
}

export async function savePasscode(id, passcode, { stateDir = defaultStateDir } = {}) {
  if (!validPasscode(passcode)) throw new Error('A passcode is 4 to 128 printable ASCII characters.');
  const target = file(id, stateDir);
  if (!target) throw new Error(`Invalid device id ${JSON.stringify(id)}.`);
  return serialized(target, async () => {
    await mkdir(directory(stateDir), { recursive: true, mode: 0o700 });
    await chmod(directory(stateDir), 0o700);
    // A name of its own for every write, so even another process saving at once cannot share it.
    const temporary = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, passcode, { mode: 0o600, flag: 'wx' });
      await chmod(temporary, 0o600);
      await rename(temporary, target);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  });
}

export async function readPasscode(id, { stateDir = defaultStateDir } = {}) {
  const target = file(id, stateDir);
  if (!target) return undefined;
  const saved = await readFile(target, 'utf8').catch(() => undefined);
  return saved !== undefined && validPasscode(saved) ? saved : undefined;
}

export const hasPasscode = async (id, options) => (await readPasscode(id, options)) !== undefined;

// Only an absent file counts as removed: any other failure leaves the passcode usable, so it is
// reported rather than confirmed.
export async function removePasscode(id, { stateDir = defaultStateDir } = {}) {
  const target = file(id, stateDir);
  if (!target) return;
  await serialized(target, () => unlink(target).catch(error => { if (error.code !== 'ENOENT') throw new Error(`The saved passcode could not be removed: ${error.code ?? error.message}.`); }));
}
