// The passcode view's tools (src/views/passcode.html). save_passcode is for the model: it opens
// the view inline in the conversation, where the person types the iPhone's passcode. The agent
// never receives it. passcode_set and passcode_clear are for the view only (ui.visibility ["app"]).
// Like the pairing tools, none of them waits in a device's queue: saving a passcode sends nothing to
// the phone. Storage is passcodes.mjs. A passcode never appears in a reply or an error.
export { passcodeTools, passcodeDefinitions, passcodeToolMeta, passcodeHints } from './passcode-catalog.mjs';
import { savePasscode, removePasscode, hasPasscode, validPasscode } from './passcodes.mjs';

const result = (value, summary) => ({ content: [{ type: 'text', text: summary ?? JSON.stringify(value) }], structuredContent: value });
const failure = (error, extra = {}) => ({ isError: true, content: [{ type: 'text', text: error }], structuredContent: { error, ...extra } });

// The iPhone a call names. Only an iPhone has a passcode Poki can type: not a simulator, and not a
// phone reached through WebDriverAgent (its id is no device id).
async function iPhone(resolve, query) {
  const target = await resolve(query);
  if (target.kind !== 'physical' || target.wda) throw new Error(`${target.name ?? target.id} is not an iPhone connected to this computer; only an iPhone's passcode can be saved.`);
  return target;
}

const elsewhere = id => `Without MCP Apps no view appears: the passcode can be saved only in a client with MCP Apps, or by the person on the Poki computer with \`poki passcode set${id ? ` --device ${id}` : ''}\`.`;

// resolve(query): the connected device a device argument names (Session.screenTarget).
export async function runPasscodeTool(name, args, { resolve, stateDir } = {}) {
  const options = stateDir ? { stateDir } : undefined;
  if (name === 'save_passcode') {
    if (args.device === undefined) return result({ view: 'ui://poki/passcode' }, `The passcode view is shown to the person in clients with MCP Apps; they choose the iPhone there and type its passcode. You never receive it. Check passcode_saved in list_devices afterwards. ${elsewhere()}`);
    const target = await iPhone(resolve, args.device);
    const saved = await hasPasscode(target.id, options);
    const label = target.name && target.name !== target.id ? `${target.name} (${target.id})` : target.id;
    const now = saved ? 'A passcode is already saved for it; the person can remove it there and save a new one.' : 'No passcode is saved for it yet.';
    return result({ device: target.id, passcode_saved: saved, view: 'ui://poki/passcode' }, `The passcode view for ${label} is shown to the person in clients with MCP Apps. ${now} The person types the passcode in the view; it is saved on the Poki computer and you never receive it. Check passcode_saved in list_devices afterwards. ${elsewhere(target.id)}`);
  }
  let target;
  try { target = await iPhone(resolve, args.device); }
  catch (error) { return failure(error.message, { reason: 'unknown_device' }); }
  if (name === 'passcode_set') {
    if (!validPasscode(args.passcode)) return failure('A passcode is 4 to 128 printable ASCII characters. Nothing was saved.', { reason: 'invalid_passcode' });
    // The error names a file system failure, never the passcode.
    try { await savePasscode(target.id, args.passcode, options); }
    catch (error) { return failure(`${error.message} Nothing was saved.`, { reason: 'save_failed' }); }
    return result({ saved: true }, 'Passcode saved.');
  }
  if (name === 'passcode_clear') {
    try { await removePasscode(target.id, options); }
    catch (error) { return failure(`${error.message} It is still saved.`, { reason: 'remove_failed', saved: await hasPasscode(target.id, options) }); }
    return result({ saved: false }, 'Passcode removed.');
  }
  throw new Error(`Unknown passcode tool ${name}.`);
}
