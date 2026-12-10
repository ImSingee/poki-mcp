// The test serves the helper in-process. Use this fixture file as its build identity before
// importing the daemon so the tests work in a checkout without native build artifacts.
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';

process.env.POKI_NATIVE = import.meta.filename;

export async function listenAsRemoteHelper(t, onConnection) {
  const remote = `/nonexistent/${randomUUID()}/config.json`;
  const directory = `/tmp/poki-remote-${process.getuid()}`;
  await mkdir(directory, { mode: 0o700, recursive: true });
  const path = join(directory, createHash('sha256').update(remote).digest('hex').slice(0, 24) + '.sock');
  const server = createServer(onConnection);
  server.listen(path);
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await rm(path + '.build', { force: true });
  });
  const { recordRemoteBuild } = await import('../../src/remote.mjs');
  await recordRemoteBuild(path, remote);
  return remote;
}
