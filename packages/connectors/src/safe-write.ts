import { scrubText } from './observability/redact.js';
import type { TargetConnector, WriteOperation, WriteResult } from './types.js';

/** The longest message a thrown write is reduced to. */
const THROWN_MESSAGE_MAX = 300;

/**
 * A thrown write as the `WriteResult` the run expects.
 *
 * `transient`: a throw out of a write is a timeout, a reset socket, a DNS
 * failure or a bug, and the first three are worth another attempt. `apply`
 * bounds the attempts, so a bug costs a few retries and then fails.
 *
 * The message is scrubbed by shape (query strings, bearer tokens, emails): a
 * transport error can quote the URL it was sending to, and some targets take
 * their credential in the query string.
 */
export function thrownWriteResult(cause: unknown): WriteResult {
  const raw = cause instanceof Error ? cause.message : String(cause);
  return {
    ok: false,
    message: scrubText(raw === '' ? 'the write failed with no message' : raw, THROWN_MESSAGE_MAX),
    failure: 'transient',
  };
}

const wrapped = new WeakMap<object, object>();

/**
 * The connector, with a `write` that never throws.
 *
 * Core records a thrown write as `failed` and never retries it
 * (`recordActionThrew` in `provision/apply.ts`), so a connector that lets a
 * socket timeout escape turns a retryable failure into a permanent one. Every
 * connector in the registry goes through this, so one that forgets its own
 * outer `catch` still honours the contract.
 *
 * Every other member is the connector's own, unchanged.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function safeWrite<T extends TargetConnector<any>>(connector: T): T {
  const cached = wrapped.get(connector);
  if (cached) return cached as T;
  const write = async (config: unknown, op: WriteOperation): Promise<WriteResult> => {
    try {
      // `await`, not a bare `return`: a rejected promise returned from inside
      // a try block is not caught by it.
      return await connector.write(config, op);
    } catch (cause) {
      return thrownWriteResult(cause);
    }
  };
  const proxy = new Proxy(connector, {
    get(target, property, receiver) {
      if (property === 'write') return write;
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
  wrapped.set(connector, proxy);
  return proxy;
}
