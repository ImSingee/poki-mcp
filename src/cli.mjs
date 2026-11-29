// The poki command: poki mcp runs the stdio MCP server, poki doctor checks this host, poki update
// updates this installation, poki passcode saves an iPhone's passcode. Modules that read the
// environment at load time (config.mjs and what imports it) are loaded only after the flags are
// applied to it.
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';

export const usage = `Usage: poki <command> [options]

Commands:
  mcp       Run the Poki MCP stdio server. An MCP client starts this command.
              --state-dir DIR        State directory (POKI_MCP_STATE_DIR)
              --approval-mode MODE   ask, host or allow (POKI_MCP_APPROVAL_MODE); unset, ask
                                     when the client supports MCP elicitation, else host
              --tools PROFILE        default or all (POKI_MCP_TOOLS)
            A flag wins over its environment variable.
  doctor    Check which components this host has and lacks. Starts nothing.
              --json                 Print the result as JSON
              --state-dir DIR        The state directory whose service is reported
            Exits 1 when a required component is missing.
  update    Update this installation.
  passcode  Save, remove or check an iPhone's passcode on this computer, for a client without
            MCP Apps (the passcode view, save_passcode, does the same in a client with them).
              set [--device ID] [--stdin]   Hidden input from a terminal; --stdin reads a pipe
              clear --device ID             Remove it
              status                        Which iPhones have one (never the passcode)
              --state-dir DIR               State directory (POKI_MCP_STATE_DIR)
  help      Show this help.

poki-mcp, the command npx -y <package URL> runs, takes these commands too; with any
other first argument, or none, it runs poki mcp with those arguments.`;

const mcpOptions = { 'state-dir': { type: 'string' }, 'approval-mode': { type: 'string' }, tools: { type: 'string' }, help: { type: 'boolean', short: 'h' } };
const doctorOptions = { 'state-dir': { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };

export class UsageError extends Error {}

function parse(args, options) {
  try { return parseArgs({ args, options, strict: true, allowPositionals: false }).values; }
  catch (error) { throw new UsageError(error.message); }
}

// The environment poki mcp runs the stdio server with: each flag replaces its variable.
export function mcpEnvironment(args, env = process.env, cwd = process.cwd()) {
  const values = parse(args, mcpOptions);
  if (values.help) return { help: true };
  const next = { ...env };
  if (values['state-dir'] !== undefined) {
    if (!values['state-dir']) throw new UsageError('--state-dir needs a directory.');
    next.POKI_MCP_STATE_DIR = resolve(cwd, values['state-dir']);
  }
  if (values['approval-mode'] !== undefined) {
    if (!['ask', 'host', 'allow'].includes(values['approval-mode'])) throw new UsageError(`--approval-mode must be ask, host or allow, not ${values['approval-mode']}.`);
    next.POKI_MCP_APPROVAL_MODE = values['approval-mode'];
  }
  if (values.tools !== undefined) {
    if (!['default', 'all'].includes(values.tools)) throw new UsageError(`--tools must be default or all, not ${values.tools}.`);
    // Only "all" changes the listed tools; any other value is the default profile.
    next.POKI_MCP_TOOLS = values.tools === 'all' ? 'all' : '';
  }
  return { env: next };
}

function applyEnvironment(env) {
  for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
  Object.assign(process.env, env);
}

async function mcp(args) {
  const { help, env } = mcpEnvironment(args);
  if (help) { console.log(usage); return; }
  applyEnvironment(env);
  await import('./stdio.mjs');
}

async function doctorCommand(args) {
  const values = parse(args, doctorOptions);
  if (values.help) { console.log(usage); return 0; }
  if (values['state-dir'] !== undefined) process.env.POKI_MCP_STATE_DIR = resolve(values['state-dir']);
  const { doctor, formatDoctor } = await import('./doctor.mjs');
  const report = await doctor();
  console.log(values.json ? JSON.stringify(report, null, 2) : formatDoctor(report));
  return report.ok ? 0 : 1;
}

export async function main(argv) {
  const [command, ...args] = argv;
  try {
    switch (command) {
      case 'mcp': return await mcp(args);
      case 'doctor': process.exitCode = await doctorCommand(args); return;
      case 'passcode': {
        const { passcodeCommand, PasscodeUsageError } = await import('./passcode-cli.mjs');
        try { process.exitCode = await passcodeCommand(args); }
        catch (error) { if (!(error instanceof PasscodeUsageError)) throw error; throw new UsageError(error.message); }
        return;
      }
      case 'update': { const { runUpdate } = await import('./update-command.mjs'); process.exitCode = runUpdate(args); return; }
      case undefined: case 'help': case '--help': case '-h': console.log(usage); return;
      default: throw new UsageError(`Unknown command: ${command}.`);
    }
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`${error.message}\n\n${usage}`);
    process.exitCode = 2;
  }
}
