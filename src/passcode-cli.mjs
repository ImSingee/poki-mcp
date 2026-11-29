// poki passcode: save, remove or check an iPhone's passcode on the Poki computer itself, for a
// client without MCP Apps (where the passcode view cannot show). It writes the same files the view
// does (passcodes.mjs), so a running service uses the change at once. The passcode is read with
// hidden input from a terminal, or with --stdin from a pipe; it is never printed or logged.
import { parseArgs } from 'node:util';
import { join, resolve } from 'node:path';
import { readdir } from 'node:fs/promises';

export const passcodeUsage = `Usage: poki passcode <set|clear|status> [options]

  set       Save an iPhone's passcode, typed with hidden input, so the agent can unlock it.
              --device ID            The iPhone (its id from list_devices). Optional with one
                                     iPhone paired over Wi-Fi.
              --stdin                Read the passcode from standard input instead of a terminal.
  clear     Remove the saved passcode.   --device ID (required)
  status    Show which iPhones have a saved passcode. Never shows a passcode.
  All take --state-dir DIR (POKI_MCP_STATE_DIR). The passcode is stored in plain text there.`;

export class PasscodeUsageError extends Error {}

const options = { device: { type: 'string' }, 'state-dir': { type: 'string' }, stdin: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };

// Reads one line from a terminal without echoing it: raw mode, so no character reaches the screen.
// Backspace deletes, Ctrl-C and Ctrl-D (on an empty line) cancel. Resolves undefined when cancelled.
export function readHidden(input, output, prompt) {
  return new Promise(resolve => {
    let value = '';
    output.write(prompt);
    const wasRaw = input.isRaw;
    input.setRawMode(true);
    input.resume();
    const finish = result => {
      input.off('data', onData);
      input.setRawMode(wasRaw ?? false);
      input.pause();
      output.write('\n');
      resolve(result);
    };
    const onData = chunk => {
      for (const char of String(chunk)) {
        if (char === '\r' || char === '\n') return finish(value);
        if (char === '\u0003' || (char === '\u0004' && !value)) return finish(undefined);
        if (char === '\u007f' || char === '\b') { value = value.slice(0, -1); continue; }
        if (char >= ' ') value += char;
      }
    };
    input.on('data', onData);
  });
}

async function readAll(input) {
  let text = '';
  input.setEncoding?.('utf8');
  for await (const chunk of input) text += chunk;
  return text;
}

// The paired iPhones this computer knows without asking the service: those paired over Wi-Fi, and
// any device that already has a saved passcode (a USB iPhone, for one).
async function knownDevices(stateDir) {
  const { registeredTargets } = await import('./pairing/registry.mjs');
  const devices = (await registeredTargets({ stateDir }).catch(() => [])).map(d => ({ id: d.id, name: d.name, wireless: true }));
  const files = await readdir(join(stateDir, 'passcodes')).catch(() => []);
  for (const file of files) if (!file.endsWith('.tmp') && !devices.some(d => d.id === file)) devices.push({ id: file, name: file });
  return devices;
}

const label = device => device.name && device.name !== device.id ? `${device.name} (${device.id})` : device.id;

// io: { stdin, stdout, stderr, env }. Returns the exit code.
export async function passcodeCommand(args, io = {}) {
  const { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env } = io;
  const [action, ...rest] = args;
  let values;
  try { ({ values } = parseArgs({ args: rest, options, strict: true, allowPositionals: false })); }
  catch (error) { throw new PasscodeUsageError(error.message); }
  if (values.help || action === 'help' || action === undefined) { stdout.write(`${passcodeUsage}\n`); return action === undefined && !values.help ? 2 : 0; }
  if (!['set', 'clear', 'status'].includes(action)) throw new PasscodeUsageError(`Unknown passcode command: ${action}.`);
  if (values['state-dir'] === '') throw new PasscodeUsageError('--state-dir needs a directory.');
  if (values.stdin && action !== 'set') throw new PasscodeUsageError('--stdin is for poki passcode set.');
  // config.mjs reads POKI_MCP_STATE_DIR when it loads; the directory is passed on explicitly.
  const stateDir = values['state-dir'] !== undefined ? resolve(values['state-dir']) : env.POKI_MCP_STATE_DIR || (await import('./config.mjs')).stateDir;
  const { savePasscode, removePasscode, hasPasscode, validPasscode } = await import('./passcodes.mjs');
  const { validId } = await import('./pairing/registry.mjs');
  const known = await knownDevices(stateDir);

  if (action === 'status') {
    if (!known.length) { stdout.write('No iPhone is paired over Wi-Fi and no passcode is saved.\n'); return 0; }
    for (const device of known) stdout.write(`${label(device)}: ${await hasPasscode(device.id, { stateDir }) ? 'passcode saved' : 'no passcode saved'}\n`);
    return 0;
  }

  let id = values.device;
  // Without --device, set takes the one iPhone paired over Wi-Fi; a USB iPhone needs its id.
  if (id === undefined && action === 'set') {
    const paired = known.filter(d => d.wireless);
    if (paired.length !== 1) throw new PasscodeUsageError(paired.length ? `Several iPhones are paired over Wi-Fi (${paired.map(label).join(', ')}); pass --device.` : 'Pass --device: the iPhone\'s id from list_devices.');
    [{ id }] = paired;
  }
  if (id === undefined) throw new PasscodeUsageError('Pass --device: the iPhone\'s id from list_devices.');
  if (!validId(id)) throw new PasscodeUsageError(`Invalid device id ${JSON.stringify(id)}: pass the id from list_devices.`);
  const device = known.find(d => d.id === id) ?? { id };

  if (action === 'clear') {
    const had = await hasPasscode(id, { stateDir });
    try { await removePasscode(id, { stateDir }); }
    catch (error) { stderr.write(`${error.message} It is still saved.\n`); return 1; }
    stdout.write(had ? `Passcode removed for ${label(device)}.\n` : `No passcode was saved for ${label(device)}.\n`);
    return 0;
  }

  let passcode;
  if (values.stdin) {
    // One line: a trailing newline (from echo or a file) is not part of the passcode.
    passcode = (await readAll(stdin)).replace(/\r?\n$/, '');
  } else {
    if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
      stderr.write('poki passcode set reads the passcode from a terminal, with hidden input. Run it in a terminal, or pass --stdin to read it from standard input.\n');
      return 2;
    }
    passcode = await readHidden(stdin, stderr, `Passcode for ${label(device)}: `);
    if (passcode === undefined) { stderr.write('Cancelled. Nothing was saved.\n'); return 1; }
    // Typed twice: a typo would make every unlock attempt wrong, and each one costs a try.
    if (validPasscode(passcode)) {
      const again = await readHidden(stdin, stderr, 'Again: ');
      if (again === undefined) { stderr.write('Cancelled. Nothing was saved.\n'); return 1; }
      if (again !== passcode) { stderr.write('The two entries differ. Nothing was saved.\n'); return 1; }
    }
  }
  if (!validPasscode(passcode)) { stderr.write('A passcode is 4 to 128 printable ASCII characters. Nothing was saved.\n'); return 1; }
  try { await savePasscode(id, passcode, { stateDir }); }
  catch (error) { stderr.write(`${error.message} Nothing was saved.\n`); return 1; }
  stdout.write(`Passcode saved for ${label(device)}, in plain text in ${join(stateDir, 'passcodes')}. The agent can unlock this iPhone with enter_passcode.\n`);
  return 0;
}
