import { guardedFetch } from '../net/guarded-fetch.js';

/** Slack's Web API. Replaced by a fake server's address in tests. */
export const SLACK_API_BASE = 'https://slack.com/api';

/** How long one Slack call may take. Inbound actions have three seconds in all. */
export const SLACK_TIMEOUT_MS = 2_500;

export type SlackMethod = 'auth.test' | 'chat.postMessage' | 'chat.update' | 'chat.postEphemeral';

/**
 * The outcome of one call. `retry` is true where trying again later can
 * succeed (a timeout, a 5xx, a rate limit); false where it cannot until an
 * administrator changes something (a revoked token, an unknown channel).
 */
export type SlackCallResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string; retry: boolean; retryAfterMs?: number };

export type SlackApi = (
  method: SlackMethod,
  token: string,
  body: Record<string, unknown>,
) => Promise<SlackCallResult>;

/** Slack `error` codes that no retry will fix. */
const PERMANENT = new Set([
  'invalid_auth',
  'not_authed',
  'account_inactive',
  'token_revoked',
  'token_expired',
  'no_permission',
  'missing_scope',
  'channel_not_found',
  'not_in_channel',
  'is_archived',
  'user_not_found',
  'cannot_dm_bot',
  'invalid_blocks',
  'msg_too_long',
  'message_not_found',
  'cant_update_message',
]);

/**
 * The real client.
 *
 * Through `guardedFetch` like every other outbound call, so demo mode refuses
 * it before a name is resolved. Only Slack's own JSON comes back; nothing in
 * it is shown to anybody but the `error` code.
 */
export function slackApi(options: {
  baseUrl?: string;
  allowPrivateAddresses: boolean;
  timeoutMs?: number;
}): SlackApi {
  const base = (options.baseUrl ?? SLACK_API_BASE).replace(/\/$/, '');
  const timeoutMs = options.timeoutMs ?? SLACK_TIMEOUT_MS;
  const send = guardedFetch({ allowPrivateAddresses: options.allowPrivateAddresses, timeoutMs, maxBytes: 256 * 1024 });
  return async (method, token, body) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await send(`${base}/${method}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          authorization: `Bearer ${token}`,
          'user-agent': 'Syntra',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (response.status === 429) {
        const seconds = Number(response.headers.get('retry-after') ?? '');
        return {
          ok: false,
          error: 'ratelimited',
          retry: true,
          ...(Number.isFinite(seconds) && seconds > 0 ? { retryAfterMs: Math.min(seconds, 3600) * 1000 } : {}),
        };
      }
      if (response.status >= 500) return { ok: false, error: `Slack returned HTTP ${response.status}`, retry: true };
      const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (data === null || typeof data !== 'object') {
        return { ok: false, error: `Slack returned HTTP ${response.status} without JSON`, retry: true };
      }
      if (data.ok === true) return { ok: true, data };
      const error = typeof data.error === 'string' ? data.error.slice(0, 100) : 'unknown_error';
      return { ok: false, error, retry: !PERMANENT.has(error) };
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause), retry: true };
    } finally {
      clearTimeout(timer);
    }
  };
}
