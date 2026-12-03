import { describe, expect, it, vi } from 'vitest';

/**
 * ssh2 replaced by a client that connects at once and serves a read stream
 * that sends one chunk and then never ends.
 */
const ssh = vi.hoisted(() => ({
  connectConfig: undefined as Record<string, unknown> | undefined,
  ended: false,
}));

vi.mock('ssh2', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  class Client extends EventEmitter {
    connect(config: Record<string, unknown>) {
      ssh.connectConfig = config;
      setImmediate(() => this.emit('ready'));
      return this;
    }
    end() {
      ssh.ended = true;
      return this;
    }
    sftp(callback: (error: Error | undefined, sftp: unknown) => void) {
      callback(undefined, {
        createReadStream: () => {
          const stream = new PassThrough();
          stream.write('employeeId,firstName\n');
          return stream;
        },
      });
    }
  }
  return { Client };
});

const { fetchFile, SftpTimeoutError } = await import('./transport.js');
const { sftpDelimitedConfigSchema } = await import('./config.js');

const config = (over: Record<string, unknown> = {}) => ({
  ...sftpDelimitedConfigSchema.parse({
    host: '127.0.0.1',
    username: 'syntra',
    remotePath: '/export/people.csv',
    hostKeyFingerprint: 'SHA256:aaa',
    ...over,
  }),
  password: 'x',
});

describe('fetchFile deadlines', () => {
  it('fails a read whose stream never ends, at timeoutMs', async () => {
    const started = Date.now();
    const failure = await fetchFile(config({ timeoutMs: 200 }), {
      allowPrivate: true,
      requirePinned: false,
    }).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(SftpTimeoutError);
    expect((failure as Error).message).toBe('SFTP read from 127.0.0.1 did not finish within 0.2 seconds.');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(ssh.ended).toBe(true);
  });

  it('passes the handshake timeout and keepalive to ssh2', async () => {
    await fetchFile(config({ timeoutMs: 50, connectTimeoutMs: 7000 }), {
      allowPrivate: true,
      requirePinned: false,
    }).catch(() => undefined);

    expect(ssh.connectConfig).toMatchObject({
      readyTimeout: 7000,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 4,
    });
  });

  it('defaults to a 20 second handshake and a 10 minute import', () => {
    expect(config()).toMatchObject({ connectTimeoutMs: 20_000, timeoutMs: 600_000 });
  });
});
