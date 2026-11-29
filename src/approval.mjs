import { work, signal } from './work.mjs';

// Who approves the tools that change apps, open links, or read and write the clipboard
// (approvedTools in tools.mjs):
//   ask   Poki asks the person through the MCP client that made the call (MCP elicitation) and waits.
//   host  Poki asks nothing. The MCP client decides, from the annotations on those tools and its own
//         tool permissions.
//   allow Nobody is asked; the operator accepted that.
// Poki never shows a dialog on its own host: every question goes to the calling client.
export const approvalModes = ['ask', 'host', 'allow'];

// An explicit mode, or undefined when none is set. ask-human is the old name of ask.
export function configuredApproval(value = process.env.POKI_MCP_APPROVAL_MODE, source = 'POKI_MCP_APPROVAL_MODE') {
  const configured = typeof value === 'string' ? value.trim() : '';
  if (!configured) return undefined;
  if (configured === 'ask-human') return 'ask';
  if (!approvalModes.includes(configured)) throw new Error(`${source}=${configured} is not one of ask, host or allow.`);
  return configured;
}

// One MCP session's mode. The service's own POKI_MCP_APPROVAL_MODE wins, then the one the session's
// client asked for (a stdio shim passes its POKI_MCP_APPROVAL_MODE or poki mcp --approval-mode). With
// neither, it follows the client: ask when it supports elicitation, else host.
export function sessionApproval({ service, requested, elicitation }) {
  if (service) return { mode: service, source: 'service' };
  if (requested) return { mode: requested, source: 'client' };
  return { mode: elicitation ? 'ask' : 'host', source: 'default' };
}

// ask (a person, asked through the client) is stricter than host (the client's own prompts), which
// is stricter than allow (nobody asked).
const strictness = { allow: 0, host: 1, ask: 2 };
export const stricterApproval = (a, b) => strictness[a] > strictness[b];

// The calling session's approval, which Coordination.call puts in the call's work context:
// { mode, source, elicitation, elicit }. Outside a call (or in a test without a daemon), the service's
// configured mode, else host.
export const currentApproval = () => work.getStore()?.approval ?? { ...sessionApproval({ service: configuredApproval() }), elicitation: false };
export const approvalMode = () => currentApproval().mode;

// How a result names its approval, and how poki_mcp_status names the mode.
export const approvalNames = { allow: 'operator-preapproved', host: 'host', ask: 'ask-human' };
export const approvalRecord = mode => ({ allow: { mode: 'operator-preapproved', approved_by: 'operator' }, host: { mode: 'host', approved_by: 'mcp-client' }, ask: { mode: 'ask-human', approved_by: 'human', asked_through: 'mcp-elicitation' } }[mode]);

// How long an approval question waits for its answer. POKI_MCP_APPROVAL_TIMEOUT_MS is for tests.
export const approvalTimeoutMs = () => { const configured = Number(process.env.POKI_MCP_APPROVAL_TIMEOUT_MS); return Number.isFinite(configured) && configured > 0 ? configured : 120000; };

const noElicitation = 'this MCP client does not support elicitation (MCP elicitation/create), so Poki cannot ask anyone';

// Asks the person a yes-or-no question through the client that made this call: a form with one
// required boolean, which common clients render as a checkbox next to Accept and Decline. Only an
// accept that ticks it counts. Resolves to { status, completed }, where status is confirmed,
// not_confirmed, declined, cancelled, timeout, error or unsupported; an error carries its message.
// A cancelled tool call rejects with its own reason instead.
export async function askPerson(message, { timeoutMs, title, description }) {
  const approval = currentApproval();
  if (!approval.elicit) return { status: 'unsupported', completed: false };
  const requestedSchema = { type: 'object', properties: { confirm: { type: 'boolean', title, description } }, required: ['confirm'] };
  let reply;
  try { reply = await approval.elicit({ mode: 'form', message, requestedSchema }, timeoutMs, signal()); }
  catch (error) {
    if (signal()?.aborted) throw signal().reason;
    return { status: 'error', completed: false, error: error.message };
  }
  if (reply.timeout) return { status: 'timeout', completed: false };
  if (reply.action === 'decline') return { status: 'declined', completed: false };
  if (reply.action === 'cancel') return { status: 'cancelled', completed: false };
  if (reply.action === 'accept') return reply.content?.confirm === true ? { status: 'confirmed', completed: true } : { status: 'not_confirmed', completed: false };
  return { status: 'error', completed: false, error: `the client answered with action ${JSON.stringify(reply.action)}` };
}

// Asks whether tool may run on target: undefined when the person confirmed it, else the refusal (a
// tool result) that says what happened. Nothing has been done at that point.
export async function askApproval(tool, target, does) {
  const seconds = Math.round(approvalTimeoutMs() / 1000);
  const device = target ? `${target.name ?? target.id}${target.name && target.name !== target.id ? ` (${target.id})` : ''}` : 'this computer';
  const answer = await askPerson(`Allow Poki to run ${tool} on ${device}? ${does}`, { timeoutMs: approvalTimeoutMs(), title: `Allow ${tool}`, description: `Tick to let ${tool} run on ${device}.` });
  if (answer.completed) return undefined;
  const why = {
    unsupported: `${tool} needs a person's approval (approval mode ask), but ${noElicitation}. Use an MCP client that supports elicitation, or set the approval mode to host (the client decides from the tool annotations) or allow (nobody is asked).`,
    declined: `The person declined ${tool}.`,
    cancelled: `The person dismissed the question about ${tool} without answering.`,
    timeout: `Nobody answered the question about ${tool} within ${seconds} s.`,
    not_confirmed: `The person accepted the question about ${tool} without ticking its confirm box.`,
    error: `Poki could not ask about ${tool}: ${answer.error}.`,
  }[answer.status];
  const stop = { timeout: 'timeout', unsupported: 'error', error: 'error' }[answer.status] ?? 'cancelled';
  return { refused: true, status: answer.status, message: `${why} Nothing was done.`, stop };
}

// request_human_action: the person does something on the device and says so. A client without
// elicitation gets an error that says why nobody was asked.
export async function askForAction(reason, seconds, target) {
  if (!currentApproval().elicit) throw new Error(`request_human_action asks the person through the MCP client, but ${noElicitation}. Ask the user in the conversation instead, then inspect the device.`);
  const device = target ? `\n\nDevice: ${target.name ?? target.id}` : '';
  const answer = await askPerson(`${reason}${device}`, { timeoutMs: seconds * 1000, title: 'Done', description: 'Tick when you have done this on the device.' });
  const message = {
    confirmed: 'The person said it is done. Inspect the device before continuing.',
    not_confirmed: 'The person accepted without ticking Done, so it is not confirmed as done.',
    declined: 'The person declined.',
    cancelled: 'The person dismissed the question without answering.',
    timeout: `Nobody answered within ${seconds} s.`,
    error: `Poki could not ask: ${answer.error}.`,
  }[answer.status];
  return { status: answer.status === 'confirmed' ? 'done' : answer.status, completed: answer.completed, message };
}
