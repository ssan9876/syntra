import { describe, expect, it } from 'vitest';
import { SLACK_REPLAY_WINDOW_SECONDS, signSlackRequest, verifySlackSignature } from './slack-signature.js';

const SECRET = 'test-signing-secret';
const NOW = new Date('2026-12-09T12:00:00Z');
const ts = (offsetSeconds = 0) => String(Math.floor(NOW.getTime() / 1000) + offsetSeconds);
const body = Buffer.from('payload=%7B%22type%22%3A%22block_actions%22%7D');

describe('verifySlackSignature', () => {
  it('accepts the signature Slack computes over the raw body', () => {
    const signature = signSlackRequest(SECRET, ts(), body);
    expect(signature).toMatch(/^v0=[0-9a-f]{64}$/);
    expect(verifySlackSignature({ signingSecret: SECRET, timestamp: ts(), signature, rawBody: body, now: NOW })).toBe('ok');
  });

  it('refuses a body changed after signing, and another secret', () => {
    const signature = signSlackRequest(SECRET, ts(), body);
    const changed = Buffer.from(`${body.toString()}x`);
    expect(verifySlackSignature({ signingSecret: SECRET, timestamp: ts(), signature, rawBody: changed, now: NOW })).toBe('bad-signature');
    expect(verifySlackSignature({ signingSecret: `${SECRET}0`, timestamp: ts(), signature, rawBody: body, now: NOW })).toBe('bad-signature');
    expect(verifySlackSignature({ signingSecret: SECRET, timestamp: ts(), signature: 'v0=00', rawBody: body, now: NOW })).toBe('bad-signature');
  });

  it('refuses a timestamp outside the replay window before looking at the signature', () => {
    const old = ts(-(SLACK_REPLAY_WINDOW_SECONDS + 1));
    const signature = signSlackRequest(SECRET, old, body);
    expect(verifySlackSignature({ signingSecret: SECRET, timestamp: old, signature, rawBody: body, now: NOW })).toBe('stale');
    const future = ts(SLACK_REPLAY_WINDOW_SECONDS + 1);
    expect(
      verifySlackSignature({ signingSecret: SECRET, timestamp: future, signature: signSlackRequest(SECRET, future, body), rawBody: body, now: NOW }),
    ).toBe('stale');
  });

  it('refuses missing or malformed headers', () => {
    expect(verifySlackSignature({ signingSecret: SECRET, timestamp: undefined, signature: 'v0=1', rawBody: body, now: NOW })).toBe('missing');
    expect(verifySlackSignature({ signingSecret: SECRET, timestamp: ts(), signature: undefined, rawBody: body, now: NOW })).toBe('missing');
    expect(verifySlackSignature({ signingSecret: SECRET, timestamp: '12abc', signature: 'v0=1', rawBody: body, now: NOW })).toBe('missing');
  });
});
