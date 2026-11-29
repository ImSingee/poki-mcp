import { randomUUID } from 'node:crypto';

// The questions the daemon asks through the MCP client that made a tool call (MCP elicitation). The
// daemon serves every HTTP request with a fresh server and transport, so the client's answer, which it
// POSTs separately, cannot find the request that asked through the SDK: each question is sent on the
// tool call's own response stream (SSE) with an id of its own, and its answer is routed back here by
// session and id (daemon.mjs, before any server sees it).
export class Elicitations {
  #pending = new Map();
  // Resolves to the client's result ({ action, content }) or { timeout: true }. Rejects with the
  // client's error, or with signal's reason when the tool call is cancelled meanwhile. A timeout or a
  // cancel tells the client the question is withdrawn.
  ask({ session, transport, relatedRequestId, params, timeoutMs, signal }) {
    const id = `poki-ask-${randomUUID()}`, key = `${session}\n${id}`;
    const withdraw = reason => transport.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason } }, { relatedRequestId }).catch(() => {});
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      const finish = settle => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); this.#pending.delete(key); settle(); };
      const timer = setTimeout(() => { finish(() => resolve({ timeout: true })); void withdraw('Nobody answered in time.'); }, Math.max(0, timeoutMs));
      const onAbort = () => { finish(() => reject(signal.reason)); void withdraw('The tool call was cancelled.'); };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#pending.set(key, message => finish(() => message.error ? reject(new Error(message.error.message ?? 'the client answered with an error')) : resolve(message.result ?? {})));
      transport.send({ jsonrpc: '2.0', id, method: 'elicitation/create', params }, { relatedRequestId }).catch(error => finish(() => reject(error)));
    });
  }
  // A POSTed body that only answers this session's questions: delivered, and true. Anything else is
  // left to the MCP server.
  deliver(session, body) {
    const messages = Array.isArray(body) ? body : [body];
    const answers = messages.length > 0 && messages.every(message => message && typeof message === 'object' && !('method' in message)
      && (typeof message.id === 'string' || typeof message.id === 'number') && ('result' in message || 'error' in message) && this.#pending.has(`${session}\n${message.id}`));
    if (!answers) return false;
    for (const message of messages) this.#pending.get(`${session}\n${message.id}`)?.(message);
    return true;
  }
}

// What a client declared in its initialize: whether it takes form elicitation. A bare elicitation: {}
// means form (the spec's rule from before modes).
export function formElicitation(capabilities) {
  const elicitation = capabilities?.elicitation;
  if (!elicitation || typeof elicitation !== 'object') return false;
  return Object.keys(elicitation).length === 0 || Boolean(elicitation.form);
}
