// The passcode view's tool names, schemas, annotations and MCP Apps _meta. Loaded by every stdio
// process to answer tools/list, so it imports nothing but zod; the tools themselves are in
// passcode-tools.mjs.
import { z } from 'zod';

export const passcodeTools = new Set(['save_passcode', 'passcode_set', 'passcode_clear']);

const device = z.string().min(1).describe('The iPhone: its id from list_devices.');
export const passcodeDefinitions = [
  ['save_passcode', 'Show the passcode view, where the person saves this iPhone\'s passcode so enter_passcode can unlock it later. Use it when the iPhone is locked and passcode_saved in list_devices is false, or when the person asks to save or remove the passcode. The person types it in the view; you never receive it, so never ask for it in chat. Clients with MCP Apps show the view inline; otherwise the passcode can be saved only on the Poki computer with `poki passcode set`.', z.object({ device: device.optional().describe('The iPhone to preselect: its id from list_devices. Without it the view lets the person choose.') }), true],
  ['passcode_set', 'Save the passcode the person typed in the passcode view for this iPhone, so enter_passcode can type it on the lock screen later. Stored in plain text on the Poki computer; never shown again.', z.object({ device, passcode: z.string().min(4).max(128) }), false],
  ['passcode_clear', 'Remove the passcode saved for this iPhone (for the passcode view).', z.object({ device }), false],
];

export const passcodeToolMeta = {
  save_passcode: { ui: { resourceUri: 'ui://poki/passcode', visibility: ['model', 'app'] }, 'ui/resourceUri': 'ui://poki/passcode', 'lobehub/ui': { preferredModelDisplayMode: 'inline' } },
  passcode_set: { ui: { visibility: ['app'] } },
  passcode_clear: { ui: { visibility: ['app'] } },
};

export const passcodeHints = {
  save_passcode: { title: 'Save the iPhone passcode', destructiveHint: false, idempotentHint: true, openWorldHint: false },
  passcode_set: { title: 'Save a passcode', destructiveHint: false, idempotentHint: true, openWorldHint: false },
  passcode_clear: { title: 'Remove the saved passcode', destructiveHint: true, idempotentHint: true, openWorldHint: false },
};
