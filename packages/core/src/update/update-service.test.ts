import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as child from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import {
  checkForUpdate,
  fetchLatestRelease,
  isNewer,
  launchUpdater,
  readProgress,
  resetUpdateCache,
} from './update-service.js';
import * as version from '../health/version.js';

// Node's own ESM namespace for a built-in module is frozen, so `vi.spyOn`
// cannot redefine `spawn` on the real `node:child_process` -- this replaces
// it with a plain, mutable object (everything else untouched) purely so the
// spy below has something it is allowed to patch.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: actual.spawn };
});

/**
 * The comparison the whole feature rests on. Get it wrong and the console
 * offers a DOWNGRADE as an update — and gets it wrong first at version 10,
 * long after anyone is still watching for it.
 */
describe('isNewer', () => {
  it('compares ordinary versions', () => {
    expect(isNewer('1.4.1', '1.4.0')).toBe(true);
    expect(isNewer('1.4.0', '1.4.1')).toBe(false);
    expect(isNewer('1.4.0', '1.4.0')).toBe(false);
  });

  /** `'1.10.0' > '1.9.0'` is false as strings. This is that test. */
  it('orders numerically, not lexically', () => {
    expect(isNewer('1.10.0', '1.9.0')).toBe(true);
    expect(isNewer('1.9.0', '1.10.0')).toBe(false);
    expect(isNewer('2.0.0', '1.99.99')).toBe(true);
    expect(isNewer('1.0.10', '1.0.9')).toBe(true);
  });

  it('treats a missing field as zero', () => {
    expect(isNewer('1.4', '1.4.0')).toBe(false);
    expect(isNewer('1.4.1', '1.4')).toBe(true);
  });

  /**
   * `dev` is never newer and never older. An install that is somebody's
   * working tree must be refused, not compared — the alternative is an
   * updater that overwrites uncommitted work with a release.
   */
  it('refuses to order dev against anything', () => {
    expect(isNewer('1.4.0', 'dev')).toBe(false);
    expect(isNewer('dev', '1.4.0')).toBe(false);
  });

  it('refuses anything that is not a number', () => {
    expect(isNewer('1.4.0-rc1', '1.4.0')).toBe(false);
    expect(isNewer('latest', '1.4.0')).toBe(false);
  });
});

const release = (over: Record<string, unknown> = {}) => ({
  tag_name: 'v1.5.0',
  published_at: '2026-08-24T19:02:11Z',
  body: 'Directory write-back.',
  ...over,
});

const jsonResponse = (body: unknown, ok = true, status = 200) =>
  ({ ok, status, json: async () => body }) as unknown as Response;

describe('fetchLatestRelease', () => {
  it('reads the version, notes and date', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(release()));
    const result = await fetchLatestRelease('tok', 'acme/syntra', fetchImpl as never);

    expect(result.ok && result.release).toMatchObject({
      version: '1.5.0',
      released: '2026-08-24T19:02:11Z',
      notes: 'Directory write-back.',
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toContain('acme/syntra/releases/latest');
    expect((init as RequestInit).headers).toMatchObject({
      authorization: 'Bearer tok',
    });
  });

  /**
   * GitHub REFUSES a request without one -- 403, "Request forbidden by
   * administrative rules. Please make sure your request has a User-Agent
   * header" -- and `fetchLatestRelease` turns any non-ok response into `null`,
   * which the console renders as "nothing to show". The lab sat on 1.5.0 with
   * a valid token, a reachable forge and a published 1.6.0 for exactly this
   * reason, and the case above did not catch it because `toMatchObject`
   * asserts the headers that ARE sent and says nothing about the one missing.
   */
  it('identifies itself, because the forge rejects a request that does not', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(release()));
    await fetchLatestRelease('tok', 'acme/syntra', fetchImpl as never);

    const [, init] = fetchImpl.mock.calls[0]!;
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers['user-agent']).toBeTruthy();
  });

  it('sends no Authorization header without a token', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(release()));
    const result = await fetchLatestRelease(null, 'acme/syntra', fetchImpl as never);

    expect(result.ok).toBe(true);
    const headers = (fetchImpl.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(headers).not.toHaveProperty('authorization');
    expect(headers['user-agent']).toBeTruthy();
  });

  it('names RELEASE_TOKEN when a tokenless lookup finds nothing (404)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({}, false, 404));
    const result = await fetchLatestRelease(null, 'acme/syntra', fetchImpl as never);
    expect(!result.ok && result.reason).toMatch(/private and RELEASE_TOKEN is not set/);
  });

  it('strips the v from the tag', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(release({ tag_name: 'v2.0.0' })));
    const result = await fetchLatestRelease('t', 'r', fetchImpl as never);
    expect(result.ok && result.release.version).toBe('2.0.0');
  });

  /**
   * A GitHub outage, a revoked token or a rate limit must not take the
   * settings page down. "We could not check" is a fine answer; a 500 because
   * a third party is unreachable is not.
   */
  it('answers, rather than throwing, when the forge is unreachable', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('ENOTFOUND'));
    const result = await fetchLatestRelease('t', 'r', fetchImpl as never);
    expect(result).toEqual({ ok: false, reason: 'the forge could not be reached' });
  });

  /**
   * Each of these is a DIFFERENT thing for an operator to do, which is the
   * whole reason the result carries a sentence rather than a null: rotate a
   * token, widen its scope, wait out a limit, or publish a first release.
   */
  it.each([
    [401, /rejected \(401\)/],
    [403, /refused the request \(403\)/],
    [404, /no published release was found for acme\/syntra \(404\)/],
    [500, /answered 500/],
  ])('says what a %s from the forge means', async (status, expected) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({}, false, status));
    const result = await fetchLatestRelease('t', 'acme/syntra', fetchImpl as never);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toMatch(expected);
  });

  it('says so when the answer carries no tag', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ body: 'notes' }));
    const result = await fetchLatestRelease('t', 'r', fetchImpl as never);
    expect(!result.ok && result.reason).toMatch(/no tag/);
  });
});

describe('checkForUpdate', () => {
  /**
   * This repository is a checkout, so `buildInfo()` reports `dev` and the
   * answer must be a refusal with somewhere to go — not an offer to overwrite
   * it with a release.
   */
  it('refuses a working tree and says what to use instead', async () => {
    const result = await checkForUpdate({
      repo: 'acme/syntra',
      token: 'tok',
      root: '/opt/syntra',
      readyUrl: 'http://127.0.0.1:3000/health/ready',
      fetchImpl: vi.fn() as never,
    });

    expect(result.updatable).toBe(false);
    expect(result.current).toBe('dev');
    expect(result.reason).toContain('deploy.sh');
    expect(result.updateAvailable).toBe(false);
  });

  it('does not call the forge for a working tree', async () => {
    const fetchImpl = vi.fn();
    await checkForUpdate({
      repo: 'r',
      token: 'tok',
      root: '/opt/syntra',
      readyUrl: 'http://127.0.0.1:3000/health/ready',
      fetchImpl: fetchImpl as never,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  // On a RELEASE install. In this checkout `buildInfo()` reports `dev`, and
  // the working-tree refusal above wins before anything else is looked at —
  // so the release case has to be arranged, not assumed.
  const asRelease = () =>
    vi.spyOn(version, 'buildInfo').mockReturnValue({
      version: '1.4.0',
      isRelease: true,
      commit: null,
      released: null,
      migrations: [],
    });

  it('checks a public repository with no token', async () => {
    resetUpdateCache();
    const spy = asRelease();
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(release()));
    try {
      const result = await checkForUpdate({
        repo: 'acme/syntra',
        token: null,
        root: '/opt/syntra',
        readyUrl: 'http://127.0.0.1:3000/health/ready',
        fetchImpl: fetchImpl as never,
      });
      expect(result.updatable).toBe(true);
      expect(result.latest?.version).toBe('1.5.0');
      expect(result.updateAvailable).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('says so when no repository is configured', async () => {
    const spy = asRelease();
    const fetchImpl = vi.fn();
    try {
      const result = await checkForUpdate({
        repo: '',
        token: null,
        root: '/opt/syntra',
        readyUrl: 'http://127.0.0.1:3000/health/ready',
        fetchImpl: fetchImpl as never,
      });
      expect(result.updatable).toBe(false);
      expect(result.reason).toBe('No release repository is configured. Set RELEASE_REPO.');
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

/**
 * The design says the check caches for an hour; nothing did. So the settings
 * page, the POST that starts an update, and every tick of the console's
 * three-second poll each made their own round trip to GitHub -- which is a
 * rate limit spent on re-learning a release list that cannot change during an
 * update, and a settings page whose load time is somebody else's uptime.
 */
/**
 * The console renders `reason` under a heading, and for a long time every
 * failure arrived there as "the release list could not be read just now" --
 * true, useless, and indistinguishable from a deployment with no releases.
 * A 403 from a request missing a header read exactly like an empty forge.
 */
describe('checkForUpdate reports why a lookup found nothing', () => {
  it('passes the refusal from the forge through, rather than a generic sentence', async () => {
    resetUpdateCache();
    const spy = vi.spyOn(version, 'buildInfo').mockReturnValue({
      version: '1.5.0',
      isRelease: true,
      commit: null,
      released: null,
      migrations: [],
    });
    try {
      const result = await checkForUpdate({
        repo: 'acme/syntra',
        token: 'tok',
        root: '/opt/syntra',
        readyUrl: 'http://127.0.0.1:3000/health/ready',
        fetchImpl: vi.fn(async () => new Response('{}', { status: 403 })) as never,
      });

      expect(result.latest).toBeNull();
      expect(result.reason).toMatch(/403/);
      // Still updatable: the deployment is fine, the lookup is not.
      expect(result.updatable).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not cache a failure, so a fixed token is seen on the next look', async () => {
    resetUpdateCache();
    const spy = vi.spyOn(version, 'buildInfo').mockReturnValue({
      version: '1.5.0',
      isRelease: true,
      commit: null,
      released: null,
      migrations: [],
    });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('{}', { status: 403 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(release())));
    const env = {
      repo: 'acme/syntra',
      token: 'tok',
      root: '/opt/syntra',
      readyUrl: 'http://127.0.0.1:3000/health/ready',
      fetchImpl: fetchImpl as never,
    };
    try {
      expect((await checkForUpdate(env)).latest).toBeNull();
      expect((await checkForUpdate(env)).latest).not.toBeNull();
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('checkForUpdate caching', () => {
  it('asks the forge once for repeated checks', async () => {
    resetUpdateCache();
    vi.spyOn(version, 'buildInfo').mockReturnValue({
      version: '1.4.0',
      isRelease: true,
      commit: null,
      released: null,
      migrations: [],
    });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(release())));
    const env = {
      repo: 'acme/syntra',
      token: 'tok',
      root: '/opt/syntra',
      readyUrl: 'http://127.0.0.1:3000/health/ready',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    };

    await checkForUpdate(env);
    await checkForUpdate(env);
    await checkForUpdate(env);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  /** A failure must not be remembered: "we could not check" for an hour after
   *  a blip is worse than checking again. */
  it('does not cache a failure', async () => {
    resetUpdateCache();
    vi.spyOn(version, 'buildInfo').mockReturnValue({
      version: '1.4.0',
      isRelease: true,
      commit: null,
      released: null,
      migrations: [],
    });
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 503 }));
    const env = {
      repo: 'acme/syntra',
      token: 'tok',
      root: '/opt/syntra',
      readyUrl: 'http://127.0.0.1:3000/health/ready',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    };

    await checkForUpdate(env);
    await checkForUpdate(env);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('readProgress', () => {
  const withStatus = (line: string): string => {
    const root = mkdtempSync(join(tmpdir(), 'syntra-root-'));
    mkdirSync(join(root, 'var'));
    writeFileSync(join(root, 'var', 'update.status'), line);
    return root;
  };

  it('reads the step and detail the updater wrote', () => {
    const root = withStatus('2026-08-24T19:10:00Z\tmigrating\tapplying migrations\n');
    expect(readProgress(root)).toEqual({
      at: '2026-08-24T19:10:00Z',
      step: 'migrating',
      detail: 'applying migrations',
      running: true,
    });
  });

  it('knows which steps mean the updater has stopped', () => {
    for (const [step, running] of [
      ['downloading', true],
      ['migrating', true],
      ['rolling-back', true],
      ['succeeded', false],
      ['failed', false],
      ['rolled_back', false],
    ] as const) {
      const root = withStatus(`2026-08-24T19:10:00Z\t${step}\tx\n`);
      expect(readProgress(root)?.running, step).toBe(running);
    }
  });

  /**
   * The status file lives on the far side of a restart. Its absence is the
   * ordinary state of an install that has never been updated, not an error.
   */
  it('is null when no update has ever run', () => {
    expect(readProgress(mkdtempSync(join(tmpdir(), 'syntra-empty-')))).toBeNull();
  });

  it('is null rather than a broken record for a malformed line', () => {
    expect(readProgress(withStatus('nonsense\n'))).toBeNull();
  });

  it('tolerates a status with no detail', () => {
    const root = withStatus('2026-08-24T19:10:00Z\tsucceeded\t\n');
    expect(readProgress(root)).toMatchObject({ step: 'succeeded', detail: '' });
  });
});

/**
 * The API is the one process that knows for certain what port it bound, and
 * the updater's automatic rollback hangs entirely on reaching it. Forwarding
 * only the token, the root and the repository meant a deployment with a
 * PORT of its own had every healthy release judged broken -- and then the
 * rollback judged the previous release broken too, for the same reason.
 */
describe('launchUpdater', () => {
  it('passes the readiness URL to the transient unit', () => {
    const spawn = vi.spyOn(child, 'spawn').mockReturnValue({
      unref: () => {},
      on: () => {},
    } as never);

    launchUpdater(
      {
        repo: 'acme/syntra',
        token: 'tok',
        root: '/opt/syntra',
        readyUrl: 'http://127.0.0.1:8443/health/ready',
      },
      '1.5.0',
    );

    const args = spawn.mock.calls[0]![1] as string[];
    expect(args).toContain('--setenv=SYNTRA_READY_URL=http://127.0.0.1:8443/health/ready');
    expect(args).toContain('--setenv=SYNTRA_RELEASE_TOKEN=tok');
  });

  it('starts the updater with no token for a public repository', () => {
    const spawn = vi.spyOn(child, 'spawn').mockReturnValue({
      unref: () => {},
      on: () => {},
    } as never);

    const launched = launchUpdater(
      { repo: 'acme/syntra', token: null, root: '/opt/syntra', readyUrl: 'http://127.0.0.1:3000/health/ready' },
      '1.5.0',
    );

    expect(launched).toEqual({ ok: true });
    const args = spawn.mock.calls.at(-1)![1] as string[];
    expect(args.some((arg) => arg.startsWith('--setenv=SYNTRA_RELEASE_TOKEN'))).toBe(false);
    expect(args).toContain('--setenv=SYNTRA_RELEASE_REPO=acme/syntra');
  });

  /**
   * `spawn` reports a missing executable ASYNCHRONOUSLY, on the child's
   * 'error' event. With no handler that is an unhandled 'error' on an
   * EventEmitter, which in Node is a thrown exception with nothing to catch it
   * -- so a host without systemd-run took the API down, having already
   * answered 202 and written an audit event saying an update had begun.
   */
  it('records a failure instead of crashing when systemd-run is missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'syntra-launch-'));
    mkdirSync(join(root, 'var'), { recursive: true });

    const handlers: Record<string, (cause: Error) => void> = {};
    vi.spyOn(child, 'spawn').mockReturnValue({
      unref: () => {},
      on: (event: string, handler: (cause: Error) => void) => {
        handlers[event] = handler;
      },
    } as never);

    launchUpdater(
      { repo: 'a/b', token: 't', root, readyUrl: 'http://127.0.0.1:3000/health/ready' },
      '1.5.0',
    );

    expect(handlers.error).toBeDefined();
    expect(() => handlers.error!(new Error('spawn systemd-run ENOENT'))).not.toThrow();

    const progress = readProgress(root);
    expect(progress?.step).toBe('failed');
    expect(progress?.running).toBe(false);
    expect(progress?.detail).toContain('systemd-run');
  });

  it('writes a request instead when the install runs as the syntra user', () => {
    const root = mkdtempSync(join(tmpdir(), 'syntra-request-'));
    mkdirSync(join(root, 'var', 'request'), { recursive: true });
    const spawn = vi.spyOn(child, 'spawn');
    spawn.mockClear();

    const launched = launchUpdater(
      { repo: 'a/b', token: 'secret', root, readyUrl: 'http://127.0.0.1:3000/health/ready' },
      '--rollback',
    );

    expect(launched).toEqual({ ok: true });
    expect(spawn).not.toHaveBeenCalled();
    const request = readFileSync(join(root, 'var', 'request', 'update'), 'utf8');
    expect(request).toBe('--rollback\n');
    expect(request).not.toContain('secret');
  });

  it('says so when the request cannot be written', () => {
    const root = mkdtempSync(join(tmpdir(), 'syntra-request-'));
    mkdirSync(join(root, 'var', 'request', 'update'), { recursive: true });

    const launched = launchUpdater(
      { repo: 'a/b', token: null, root, readyUrl: 'http://127.0.0.1:3000/health/ready' },
      '1.5.0',
    );

    expect(launched.ok).toBe(false);
    expect(launched.ok ? '' : launched.reason).toContain('var/request');
  });
});
