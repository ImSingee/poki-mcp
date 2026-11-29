#!/usr/bin/env node
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { root } from '../src/config.mjs';

const name = process.argv[2] ?? 'poki_mcp_status';
const args = JSON.parse(process.argv[3] ?? '{}');
// In a terminal this client answers Poki's questions (MCP elicitation) there; elsewhere it declares
// no elicitation, so its session is in host mode unless POKI_MCP_APPROVAL_MODE says otherwise.
const terminal = Boolean(process.stdin.isTTY && process.stderr.isTTY);
const client = new Client({ name: 'poki-mcp-cli', version: '0.2.0' }, terminal ? { capabilities: { elicitation: { form: {} } } } : {});
if (terminal) client.setRequestHandler('elicitation/create', async (request, ctx) => {
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await prompt.question(`${request.params.message}\nConfirm? [y/N] `, { signal: ctx.mcpReq.signal });
    if (!/^y(es)?$/i.test(answer.trim())) return { action: 'decline' };
    // Poki's questions have one boolean field, the confirmation given here.
    const fields = Object.entries(request.params.requestedSchema?.properties ?? {}).filter(([, field]) => field.type === 'boolean');
    return { action: 'accept', content: Object.fromEntries(fields.map(([field]) => [field, true])) };
  } catch { return { action: 'cancel' }; }
  finally { prompt.close(); }
});
try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'src/stdio.mjs')], env: { ...process.env, POKI_MCP_SESSION: process.env.POKI_MCP_SESSION ?? 'terminal' } }));
  const result = await client.callTool({ name, arguments: args }, { timeout: 3700000 });
  for (const [index, content] of result.content.entries()) {
    if (content.type === 'image') {
      const dir = join(root, '.runtime/calls');
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, `${Date.now()}-${index}.${content.mimeType === 'image/jpeg' ? 'jpg' : 'png'}`);
      await writeFile(path, Buffer.from(content.data, 'base64'), { mode: 0o600 });
      console.log(path);
    } else if (content.type === 'text') console.log(content.text);
  }
  if (result.isError) process.exitCode = 1;
} finally { await client.close(); }
