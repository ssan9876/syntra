import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXIT } from './errors.js';
import { problem, startFakeApi, type FakeApi } from './testing/fake-api.js';
import { TOKEN, syntra, testIo, type TestIo } from './testing/test-io.js';

let api: FakeApi;
let dir: string;
let io: TestIo;

const WHOAMI = {
  account: { id: '11111111-1111-4111-8111-111111111111', login: 'svc-ci', displayName: 'CI', email: 'ci@acme.test', kind: 'service' },
  tenant: { id: '22222222-2222-4222-8222-222222222222', name: 'Acme', slug: 'acme' },
  credential: {
    kind: 'token',
    tokenId: '33333333-3333-4333-8333-333333333333',
    tokenName: 'CI pipeline',
    scopes: ['identity.read', 'provision.read'],
    expiresAt: null,
  },
  permissions: ['identity.read', 'provision.read'],
};

beforeEach(async () => {
  api = await startFakeApi();
  dir = mkdtempSync(join(tmpdir(), 'syntra-cli-'));
  io = testIo({ env: { SYNTRA_CONFIG: join(dir, 'config.json'), SYNTRA_URL: api.url, SYNTRA_TOKEN: TOKEN } });
  api.route('GET /api/admin/whoami', { body: WHOAMI });
});

afterEach(async () => {
  await api.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The token appears in no output, ever. */
function expectNoToken(...texts: string[]): void {
  for (const text of texts) expect(text).not.toContain(TOKEN);
}

describe('configuration', () => {
  it('sends the token as a bearer header and nowhere else', async () => {
    api.route('GET /api/admin/persons', { body: { persons: [], total: 0, page: 1, pageSize: 50 } });
    const ran = await syntra(io, 'people', '--verbose');
    expect(ran.code).toBe(EXIT.ok);
    const [request] = api.requests;
    expect(request!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(request!.path + request!.query.toString()).not.toContain(TOKEN);
    expect(ran.stderr).toContain('> GET');
    expectNoToken(ran.stdout, ran.stderr);
  });

  it('refuses --token, and a token pasted as an argument, without repeating it', async () => {
    for (const argv of [['people', '--token', TOKEN], ['people', `--token=${TOKEN}`], ['people', TOKEN]]) {
      const ran = await syntra(io, ...argv);
      expect(ran.code).toBe(EXIT.usage);
      expectNoToken(ran.stdout, ran.stderr);
    }
    expect(api.requests).toHaveLength(0);
  });

  it('reads the token from --token-file', async () => {
    const file = join(dir, 'token');
    writeFileSync(file, `${TOKEN}\n`);
    const plain = testIo({ env: { SYNTRA_CONFIG: join(dir, 'config.json'), SYNTRA_URL: api.url } });
    const ran = await syntra(plain, 'whoami', '--token-file', file);
    expect(ran.code).toBe(EXIT.ok);
    expect(api.requests[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('says what is missing when nothing is configured', async () => {
    const bare = testIo({ env: { SYNTRA_CONFIG: join(dir, 'config.json') } });
    const ran = await syntra(bare, 'people');
    expect(ran.code).toBe(EXIT.usage);
    expect(ran.stderr).toBe('No server configured. Run syntra login, or set SYNTRA_URL or --url.\n');
  });

  it('refuses a token of the wrong shape without printing it', async () => {
    const odd = testIo({ env: { SYNTRA_CONFIG: join(dir, 'config.json'), SYNTRA_URL: api.url, SYNTRA_TOKEN: 'ghp_notours' } });
    const ran = await syntra(odd, 'people');
    expect(ran.code).toBe(EXIT.usage);
    expect(ran.stderr).toBe('Token from SYNTRA_TOKEN is not a Syntra API token (syntra_pat_…).\n');
  });
});

describe('login, logout, whoami', () => {
  const fresh = () => {
    const login = testIo({ env: { SYNTRA_CONFIG: join(dir, 'config.json') }, interactive: true });
    login.secret = TOKEN;
    return login;
  };

  it('stores the token read without echo after checking it, and never prints it', async () => {
    const login = fresh();
    const ran = await syntra(login, 'login', '--url', `${api.url}/`);
    expect(ran.code).toBe(EXIT.ok);
    expect(ran.stdout).toContain('Signed in to Acme as svc-ci with token "CI pipeline". Saved to profile "default"');
    expectNoToken(ran.stdout, ran.stderr, ...login.prompts);

    const saved = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    expect(saved.profiles.default).toEqual({ url: api.url, token: TOKEN });
    if (process.platform !== 'win32') expect(statSync(join(dir, 'config.json')).mode & 0o777).toBe(0o600);

    // The stored profile is used from then on.
    const whoami = await syntra(testIo({ env: { SYNTRA_CONFIG: join(dir, 'config.json') } }), 'whoami');
    expect(whoami.code).toBe(EXIT.ok);
    expect(whoami.stdout).toContain('Tenant       Acme (acme)');
    expect(whoami.stdout).toContain('Scopes       identity.read, provision.read');
    expectNoToken(whoami.stdout, whoami.stderr);
  });

  it('saves nothing when the server refuses the token', async () => {
    api.route('GET /api/admin/whoami', problem(401, 'unauthenticated', 'Unauthenticated'));
    const ran = await syntra(fresh(), 'login', '--url', api.url);
    expect(ran.code).toBe(EXIT.refused);
    expect(ran.stderr).toBe('Token not accepted: it is revoked, expired, or from another tenant. Run syntra login with a new token.\n');
    expect(() => statSync(join(dir, 'config.json'))).toThrow();
  });

  it('removes the token on logout and keeps the address', async () => {
    await syntra(fresh(), 'login', '--url', api.url);
    const ran = await syntra(testIo({ env: { SYNTRA_CONFIG: join(dir, 'config.json') } }), 'logout');
    expect(ran.code).toBe(EXIT.ok);
    expect(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).profiles.default).toEqual({ url: api.url });
  });

  it.skipIf(process.platform === 'win32')('refuses a profile file other users can read', async () => {
    await syntra(fresh(), 'login', '--url', api.url);
    const { chmodSync } = await import('node:fs');
    chmodSync(join(dir, 'config.json'), 0o644);
    const ran = await syntra(testIo({ env: { SYNTRA_CONFIG: join(dir, 'config.json') } }), 'whoami');
    expect(ran.code).toBe(EXIT.usage);
    expect(ran.stderr).toContain('is readable by other users (mode 644)');
  });

  it("lists which commands the token's permissions allow", async () => {
    const ran = await syntra(io, 'whoami', '--json');
    const body = JSON.parse(ran.stdout);
    expect(body.commands).toContainEqual({ command: 'people', allowed: true, missing: '' });
    expect(body.commands).toContainEqual({ command: 'runs start', allowed: false, missing: 'provision.manage' });
    expectNoToken(ran.stdout);
  });
});

describe('lists', () => {
  const person = (n: number) => ({ id: `p-${n}`, givenName: 'Ada', familyName: `Number${n}`, businessEmail: null, status: 'active' });

  it('prints one page of 50 by default, and says how many there are', async () => {
    api.route('GET /api/admin/persons', (request) => ({
      body: { persons: Array.from({ length: Number(request.query.get('pageSize')) }, (_, i) => person(i)), total: 120, page: 1, pageSize: 50 },
    }));
    const ran = await syntra(io, 'people');
    expect(ran.code).toBe(EXIT.ok);
    expect(api.requests[0]!.query.get('pageSize')).toBe('50');
    expect(ran.stdout.split('\n')[0]).toMatch(/^ID\s+NAME\s+BUSINESS EMAIL\s+STATUS$/);
    expect(ran.stderr).toBe('Showing 50 of 120 people. Use --limit or --all for more.\n');
  });

  it('pages through everything with --all', async () => {
    api.route('GET /api/admin/persons', (request) => {
      const page = Number(request.query.get('page'));
      const size = page < 3 ? 200 : 10;
      return { body: { persons: Array.from({ length: size }, (_, i) => person(page * 1000 + i)), total: 410, page, pageSize: 200 } };
    });
    const ran = await syntra(io, 'people', '--all', '--json', '--search', 'ada', '--status', 'active');
    expect(ran.code).toBe(EXIT.ok);
    expect(JSON.parse(ran.stdout)).toHaveLength(410);
    expect(api.requests.map((r) => r.query.get('page'))).toEqual(['1', '2', '3']);
    expect(api.requests[0]!.query.get('q')).toBe('ada');
    expect(api.requests[0]!.query.get('status')).toBe('active');
  });

  it('refuses a filter value the API would refuse', async () => {
    const ran = await syntra(io, 'groups', '--status', 'deleted');
    expect(ran.code).toBe(EXIT.usage);
    expect(ran.stderr).toBe('--status must be one of active, inactive, not "deleted".\n');
  });

  it('says so when a list is empty', async () => {
    api.route('GET /api/admin/targets', { body: { targets: [] } });
    const ran = await syntra(io, 'targets');
    expect(ran.stdout).toBe('No targets found.\n');
  });
});

describe('errors and exit codes', () => {
  it("prints the API's title and detail, and exit 3 for a refusal", async () => {
    api.route('GET /api/admin/persons', problem(403, 'forbidden', 'Forbidden', 'Requires identity.read'));
    const ran = await syntra(io, 'people');
    expect(ran.code).toBe(EXIT.refused);
    expect(ran.stderr).toBe('Forbidden: Requires identity.read.\n');
  });

  it('adds the method, status and request id with --verbose', async () => {
    api.route('GET /api/admin/persons', problem(500, 'internal-error', 'Internal Server Error', 'Something went wrong on the server. The log has the cause under request id req-9f.', { requestId: 'req-9f' }));
    const ran = await syntra(io, 'people', '--verbose');
    expect(ran.code).toBe(EXIT.unavailable);
    expect(ran.stderr).toContain('GET /api/admin/persons answered 500 internal-error, request id req-9f.');
    expectNoToken(ran.stderr);
  });

  it('names the field of a validation failure', async () => {
    api.route('POST /api/admin/targets/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/external-write-stop', problem(400, 'validation-failed', 'Validation failed', undefined, { errors: [{ path: 'reason', message: 'Too long' }] }));
    api.route('GET /api/admin/targets', { body: { targets: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Acme AD' }] } });
    const ran = await syntra(io, 'writes', 'stop', '--target', 'Acme AD', '--reason', 'x');
    expect(ran.code).toBe(EXIT.refused);
    expect(ran.stderr).toBe('Validation failed.\n  reason: Too long\n');
  });

  it('exits 5 when the server cannot be reached', async () => {
    await api.close();
    const ran = await syntra(io, 'people');
    expect(ran.code).toBe(EXIT.unavailable);
    expect(ran.stderr).toMatch(/^Could not reach 127\.0\.0\.1:\d+: connection refused\.\n$/);
    api = await startFakeApi();
  });

  it('exits 5 on a proxy that answers with HTML', async () => {
    api.route('GET /api/admin/persons', { status: 502, headers: { 'content-type': 'text/html' }, body: '<html>bad gateway</html>' });
    const ran = await syntra(io, 'people');
    expect(ran.code).toBe(EXIT.unavailable);
    expect(ran.stderr).toBe('Bad gateway.\n');
  });

  it('refuses a session-only operation without sending it', async () => {
    const ran = await syntra(io, 'api', 'POST', '/api/admin/backups');
    expect(ran.code).toBe(EXIT.refused);
    expect(ran.stderr).toBe('Session only: POST /api/admin/backups refuses API tokens. Use the console.\n');
    expect(api.requests).toHaveLength(0);
  });

  it('says plainly when the server refuses a token at a route', async () => {
    api.route('GET /api/admin/roles', problem(403, 'token-not-accepted', 'API tokens not accepted here', 'Sign in with a user account to use this route.'));
    const ran = await syntra(io, 'api', 'GET', '/api/admin/roles');
    expect(ran.code).toBe(EXIT.refused);
    expect(ran.stderr).toBe('Session only: GET /api/admin/roles refuses API tokens. Use the console.\n');
  });

  it('exits 2 on an unknown command or flag', async () => {
    expect((await syntra(io, 'frobnicate')).code).toBe(EXIT.usage);
    const ran = await syntra(io, 'people', '--frob');
    expect(ran.code).toBe(EXIT.usage);
    expect(ran.stderr).toBe("Unknown option '--frob'.\nUsage: syntra people  [--search <text>] [--status active|inactive] [--limit <n> | --all] [--json]\n");
  });
});

describe('held changes', () => {
  const CHANGE_ID = '44444444-4444-4444-8444-444444444444';
  const HELD = {
    status: 202,
    headers: { location: `/api/admin/change-requests/${CHANGE_ID}` },
    body: { status: 'pending_approval', changeRequestId: CHANGE_ID, links: { self: `/api/admin/change-requests/${CHANGE_ID}` } },
  };
  const request = (status: string, extra: object = {}) => ({
    body: {
      id: CHANGE_ID, changeClass: 'webhook_endpoint', operation: 'notify.webhook_create', targetType: 'WebhookEndpoint',
      targetId: null, summary: 'Create webhook Ticketing', status, requestedAt: '2026-12-06T12:00:00.000Z',
      expiresAt: '2026-12-09T12:00:00.000Z', decidedAt: null, closedReason: null, objectId: null, ...extra,
    },
  });
  const webhook = ['api', 'POST', '/api/admin/webhooks', '--data', '{"name":"Ticketing","url":"https://hooks.example.com","events":[]}'];

  it('asks for --reason when the API wants one, and exits 4', async () => {
    api.route('POST /api/admin/webhooks', problem(409, 'change-approval-required', 'Approval required', 'Webhook endpoints: nothing has changed. Add a reason to send it to another administrator for approval.'));
    const ran = await syntra(io, ...webhook);
    expect(ran.code).toBe(EXIT.waiting);
    expect(ran.stderr).toContain('Approval required: Webhook endpoints: nothing has changed.');
  });

  it('sends the reason URI-encoded and prints the change request id', async () => {
    api.route('POST /api/admin/webhooks', HELD);
    const ran = await syntra(io, ...webhook, '--reason', 'CHG-1: ticketing hook, ü');
    expect(ran.code).toBe(EXIT.waiting);
    expect(api.requests[0]!.headers['x-syntra-change-reason']).toBe(encodeURIComponent('CHG-1: ticketing hook, ü'));
    expect(ran.stderr).toContain(`Held for approval: change request ${CHANGE_ID}.`);
  });

  it('follows it with --wait until it is applied', async () => {
    api.route('POST /api/admin/webhooks', HELD);
    api.route(`GET /api/admin/change-requests/${CHANGE_ID}`, (_r, nth) =>
      nth < 3 ? request('pending') : request('applied', { objectId: '55555555-5555-4555-8555-555555555555' }),
    );
    const ran = await syntra(io, ...webhook, '--reason', 'CHG-1', '--wait');
    expect(ran.code).toBe(EXIT.ok);
    expect(ran.stdout).toBe(`Change request ${CHANGE_ID} applied: 55555555-5555-4555-8555-555555555555.\n`);
    expect(io.slept).toBe(10_000);
  });

  it('exits 1 when it is rejected, and 4 when nobody decides in time', async () => {
    api.route(`GET /api/admin/change-requests/${CHANGE_ID}`, request('rejected', { closedReason: 'Not this week' }));
    const rejected = await syntra(io, 'change-requests', 'wait', CHANGE_ID);
    expect(rejected.code).toBe(EXIT.failed);
    expect(rejected.stderr).toContain(`Change request ${CHANGE_ID} was rejected: Not this week. Nothing was changed.`);

    api.route(`GET /api/admin/change-requests/${CHANGE_ID}`, request('pending'));
    const pending = await syntra(io, 'change-requests', 'wait', CHANGE_ID, '--timeout', '1m');
    expect(pending.code).toBe(EXIT.waiting);
    expect(pending.stderr).toContain('is still waiting for approval after 1m.');
  });

  it('lists your own change requests', async () => {
    api.route('GET /api/admin/change-requests', { body: { requests: [request('pending').body] } });
    const ran = await syntra(io, 'change-requests', '--json');
    expect(JSON.parse(ran.stdout)).toEqual([request('pending').body]);
  });
});
