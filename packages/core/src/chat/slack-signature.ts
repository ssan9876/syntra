import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * How far a Slack request's timestamp may be from our clock, in seconds.
 * Slack's own guidance: anything older than five minutes is a replay.
 */
export const SLACK_REPLAY_WINDOW_SECONDS = 300;

export type SlackSignatureVerdict = 'ok' | 'missing' | 'stale' | 'bad-signature';

/**
 * Slack's v0 request signature: `v0=` + hex HMAC-SHA256 of
 * `v0:<timestamp>:<raw body>` under the app's signing secret.
 *
 * Checked over the RAW bytes as they arrived, before anything parses them,
 * and compared in constant time. The timestamp is checked first: a stale
 * request is refused whatever its signature says.
 */
export function verifySlackSignature(input: {
  signingSecret: string;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: Buffer;
  now?: Date;
}): SlackSignatureVerdict {
  const { timestamp, signature } = input;
  if (timestamp === undefined || signature === undefined) return 'missing';
  if (!/^\d{1,12}$/.test(timestamp)) return 'missing';
  const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1000);
  if (Math.abs(nowSeconds - Number(timestamp)) > SLACK_REPLAY_WINDOW_SECONDS) return 'stale';

  const expected = signSlackRequest(input.signingSecret, timestamp, input.rawBody);
  const given = Buffer.from(signature, 'utf8');
  const wanted = Buffer.from(expected, 'utf8');
  if (given.length !== wanted.length) return 'bad-signature';
  return timingSafeEqual(given, wanted) ? 'ok' : 'bad-signature';
}

/** The signature Slack would send. Exported for tests and the fake Slack server. */
export function signSlackRequest(signingSecret: string, timestamp: string, rawBody: Buffer | string): string {
  const hmac = createHmac('sha256', signingSecret);
  hmac.update(`v0:${timestamp}:`);
  hmac.update(rawBody);
  return `v0=${hmac.digest('hex')}`;
}
