import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isTransportError, readRetry, retryingGet } from './retry.js';

let waits: number[];

beforeEach(() => {
  waits = [];
  vi.spyOn(readRetry, 'sleep').mockImplementation(async (ms) => {
    waits.push(ms);
  });
});

const answer = (status: number, headers: Record<string, string> = {}) => ({ status, headers: new Headers(headers) });

/** Answers in order, then the last one for ever. */
const sequence = (...steps: (ReturnType<typeof answer> | Error)[]) => {
  let index = 0;
  const send = vi.fn(async () => {
    const step = steps[Math.min(index, steps.length - 1)]!;
    index += 1;
    if (step instanceof Error) throw step;
    return step;
  });
  return send;
};

describe('retryingGet', () => {
  it('returns the first success without waiting', async () => {
    const send = sequence(answer(200));
    expect((await retryingGet(send)).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    expect(waits).toEqual([]);
  });

  it('stops after the attempt limit and returns the last answer', async () => {
    vi.spyOn(readRetry, 'jitter').mockImplementation((ms) => ms);
    const send = sequence(answer(503));
    expect((await retryingGet(send)).status).toBe(503);
    expect(send).toHaveBeenCalledTimes(readRetry.attempts);
    expect(waits).toEqual([1000, 2000, 4000]);
  });

  it('waits as long as Retry-After says, capped', async () => {
    const send = sequence(answer(429, { 'retry-after': '5' }), answer(429, { 'retry-after': '600' }), answer(200));
    expect((await retryingGet(send)).status).toBe(200);
    expect(waits).toEqual([5000, readRetry.maxWaitMs]);
  });

  it('spreads a backoff between half and all of it', async () => {
    const send = sequence(answer(500), answer(500), answer(200));
    await retryingGet(send);
    expect(waits[0]).toBeGreaterThanOrEqual(500);
    expect(waits[0]).toBeLessThanOrEqual(1000);
    expect(waits[1]).toBeGreaterThanOrEqual(1000);
    expect(waits[1]).toBeLessThanOrEqual(2000);
  });

  it('does not ask again for a 4xx other than 429', async () => {
    const send = sequence(answer(404));
    expect((await retryingGet(send)).status).toBe(404);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('asks again after a timeout or a reset, and throws the last one', async () => {
    const timeout = new Error('https://x.example/ did not answer in time');
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    expect((await retryingGet(sequence(timeout, reset, answer(200)))).status).toBe(200);

    const send = sequence(reset);
    await expect(retryingGet(send)).rejects.toThrow(/ECONNRESET/);
    expect(send).toHaveBeenCalledTimes(readRetry.attempts);
  });

  it('throws at once an error that will not change', async () => {
    const send = sequence(new Error('x.example resolves to a private network address.'));
    await expect(retryingGet(send)).rejects.toThrow(/private network/);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('isTransportError', () => {
  it('knows a timeout and a reset from a refusal', () => {
    expect(isTransportError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }))).toBe(true);
    expect(isTransportError(new Error('socket hang up'))).toBe(true);
    expect(isTransportError(Object.assign(new Error('x'), { code: 'ENOTFOUND' }))).toBe(false);
    expect(isTransportError(new Error('answered with a redirect, which is not followed'))).toBe(false);
    expect(isTransportError('a string')).toBe(false);
  });
});
