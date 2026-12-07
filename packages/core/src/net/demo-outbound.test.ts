import { createServer, type AddressInfo, type Server } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setOutboundDemoMode } from './outbound.js';
import { httpPoster } from '../notify/webhook-jobs.js';
import { httpsPoster } from '../siem/stream-jobs.js';
import { syslogSender } from '../siem/syslog-sender.js';
import { slackApi } from '../chat/slack-api.js';

/**
 * Demo mode (`SYNTRA_DEMO=1`) against the senders core owns: webhook
 * deliveries and back-channel logout (both `httpPoster`), and audit streams
 * over HTTPS and syslog. The far end counts connections; see
 * `connectors/src/net/demo.test.ts` for the connector paths.
 */

let server: Server;
let connections = 0;
let port = 0;

beforeEach(async () => {
  connections = 0;
  server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  setOutboundDemoMode(false);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const REFUSED = /Connection to 127\.0\.0\.1 refused: outbound connections are off in this demo\./;

const outcomeOf = (run: () => Promise<unknown>) =>
  run().then(
    (value) => ({ ok: true as const, text: JSON.stringify(value ?? null) }),
    (cause: unknown) => ({ ok: false as const, text: cause instanceof Error ? cause.message : String(cause) }),
  );

const PATHS: { name: string; run: () => Promise<unknown> }[] = [
  {
    name: 'webhook delivery and back-channel logout (httpPoster)',
    run: () => httpPoster(true)(`http://127.0.0.1:${port}/hook`, '{}', { 'content-type': 'application/json' }, 2000),
  },
  {
    name: 'audit stream over HTTPS (httpsPoster)',
    run: () => httpsPoster(true)(`http://127.0.0.1:${port}/siem`, '[]', { 'content-type': 'application/json' }),
  },
  {
    name: 'Slack Web API (slackApi)',
    run: async () => {
      const result = await slackApi({ baseUrl: `http://127.0.0.1:${port}/api`, allowPrivateAddresses: true })('chat.postMessage', 'xoxb-test', {});
      if (!result.ok) throw new Error(result.error);
      return result;
    },
  },
  {
    name: 'audit stream over syslog (syslogSender)',
    run: () =>
      syslogSender({ allowPrivateAddresses: true, timeoutMs: 2000 })(
        { host: '127.0.0.1', port, tls: false },
        ['<14>1 2026-12-04T00:00:00Z syntra - - - - demo\n'],
      ),
  },
];

describe('demo mode outbound refusal in core', () => {
  for (const path of PATHS) {
    describe(path.name, () => {
      it('is refused in demo mode, before a socket is opened', async () => {
        setOutboundDemoMode(true);
        const outcome = await outcomeOf(path.run);
        expect(outcome.text).toMatch(REFUSED);
        expect(connections).toBe(0);
      });

      it('connects when demo mode is off', async () => {
        setOutboundDemoMode(false);
        const outcome = await outcomeOf(path.run);
        expect(outcome.text).not.toMatch(REFUSED);
        expect(connections).toBeGreaterThan(0);
      });
    });
  }
});
