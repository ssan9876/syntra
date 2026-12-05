import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePoll } from './use-poll.js';

let hidden = false;

function setHidden(value: boolean) {
  hidden = value;
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('usePoll', () => {
  it('runs at once and then on each interval', () => {
    const tick = vi.fn();
    renderHook(() => usePoll(tick, 1000));

    expect(tick).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(3000); });
    expect(tick).toHaveBeenCalledTimes(4);
  });

  it('marks its requests as background', () => {
    const tick = vi.fn();
    renderHook(() => usePoll(tick, 1000));

    const init = tick.mock.calls[0]![0] as RequestInit;
    expect(init.headers).toEqual({ 'x-syntra-background': '1' });
  });

  it('sends nothing while the tab is hidden, and catches up when it is shown', () => {
    const tick = vi.fn();
    renderHook(() => usePoll(tick, 1000));

    act(() => { setHidden(true); });
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(tick).toHaveBeenCalledTimes(1);

    act(() => { setHidden(false); });
    expect(tick).toHaveBeenCalledTimes(2);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(tick).toHaveBeenCalledTimes(3);
  });

  it('does not start while the tab is hidden', () => {
    hidden = true;
    const tick = vi.fn();
    renderHook(() => usePoll(tick, 1000));

    act(() => { vi.advanceTimersByTime(5000); });
    expect(tick).not.toHaveBeenCalled();
  });

  it('stops on unmount', () => {
    const tick = vi.fn();
    const { unmount } = renderHook(() => usePoll(tick, 1000));

    unmount();
    act(() => { vi.advanceTimersByTime(5000); });
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it('waits one interval when not immediate', () => {
    const tick = vi.fn();
    renderHook(() => usePoll(tick, 1000, [], true, { immediate: false }));

    expect(tick).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it('does not overlap a request that has not settled', async () => {
    let settle: () => void = () => undefined;
    const tick = vi.fn(() => new Promise<void>((resolve) => { settle = resolve; }));
    renderHook(() => usePoll(tick, 1000));

    act(() => { vi.advanceTimersByTime(3000); });
    expect(tick).toHaveBeenCalledTimes(1);

    await act(async () => {
      settle();
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it('does nothing when disabled', () => {
    const tick = vi.fn();
    renderHook(() => usePoll(tick, 1000, [], false));

    act(() => { vi.advanceTimersByTime(5000); });
    expect(tick).not.toHaveBeenCalled();
  });

  it('swallows a failed poll', async () => {
    const tick = vi.fn().mockRejectedValue(new Error('offline'));
    renderHook(() => usePoll(tick, 1000));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(tick).toHaveBeenCalledTimes(2);
  });
});
