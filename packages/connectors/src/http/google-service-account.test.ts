import { generateKeyPairSync, verify } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { googleWorkspaceDocument } from './documents/index.js';
import { httpConnectorDocument, type HttpConnectorDocument } from './document.js';
import { httpTargetConnector } from './connector.js';
import { forgetAccessTokens, readRetry } from './client.js';
import { isServiceAccountSubject, parseServiceAccountKey, serviceAccountAssertion } from './google-service-account.js';

/**
 * `guardedFetch` is replaced at the module boundary, as in `connector.test.ts`,
 * so the token request is proven to go through the outbound guard: a request
 * made any other way would not be recorded here.
 */
let calls: { url: string; method: string; headers: Record<string, string>; body: string; guard: unknown }[];
let responder: (call: (typeof calls)[number]) => { status: number; body: unknown; headers?: Record<string, string> };

vi.mock('../net/guarded-fetch.js', () => ({
  guardedFetch: (guard: unknown) => async (url: string | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const call = { url: String(url), method: init?.method ?? 'GET', headers, body: String(init?.body ?? ''), guard };
    calls.push(call);
    const answer = responder(call);
    return new Response(answer.body === null ? '' : JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/json', ...(answer.headers ?? {}) },
    });
  },
}));

const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const keyFile = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: 'service_account',
    project_id: 'acme-iam',
    private_key_id: 'kid-1',
    private_key: PEM,
    client_email: 'syntra@acme-iam.iam.gserviceaccount.com',
    client_id: '1234567890',
    token_uri: TOKEN_URI,
    ...over,
  });

const SUBJECT = 'admin@acme.test';
const SCOPES = [
  'https://www.googleapis.com/auth/admin.directory.user',
  'https://www.googleapis.com/auth/admin.directory.group.member',
];

const document = (over: Partial<HttpConnectorDocument> = {}): HttpConnectorDocument => ({
  name: 'Google',
  version: 1,
  baseUrl: 'https://admin.googleapis.com/admin/directory/v1',
  auth: { type: 'google_service_account', subject: SUBJECT, scopes: SCOPES },
  account: {
    list: { path: '/users', itemsAt: 'users' },
    anchorAt: 'id',
    disable: { method: 'PUT', path: '/users/{{anchor}}', body: { suspended: true } },
  },
  ...over,
});

const config = (bindPassword = keyFile(), doc = document()) => ({ document: doc, bindPassword });

const isToken = (call: { url: string }) => call.url === TOKEN_URI;
const tokenCalls = () => calls.filter(isToken);

/** Answers the token endpoint with `token`, and the API with an empty list. */
const answering =
  (token: () => { status: number; body: unknown; headers?: Record<string, string> }) =>
  (call: (typeof calls)[number]) =>
    isToken(call) ? token() : { status: 200, body: { users: [] } };

const read = async (cfg = config()) => {
  for await (const _ of httpTargetConnector.read(cfg)) void _;
};

const disable = (cfg = config()) =>
  httpTargetConnector.write(cfg, { op: 'disable_account', actionId: 'a-1', anchor: 'u-1' } as never);

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;

let issued: number;

beforeEach(() => {
  calls = [];
  issued = 0;
  responder = answering(() => ({ status: 200, body: { access_token: `token-${++issued}`, expires_in: 3600 } }));
  forgetAccessTokens();
  vi.spyOn(readRetry, 'sleep').mockImplementation(async () => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the signed assertion', () => {
  it('is an RS256 JWT for the subject, signed by the key', () => {
    const key = parseServiceAccountKey(keyFile());
    const now = Date.UTC(2026, 11, 4, 12, 0, 0);
    const jwt = serviceAccountAssertion(key, { subject: SUBJECT, scopes: SCOPES }, now);
    const [header, claims, signature] = jwt.split('.');

    expect(decode(header!)).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'kid-1' });
    expect(decode(claims!)).toEqual({
      iss: 'syntra@acme-iam.iam.gserviceaccount.com',
      sub: SUBJECT,
      scope: SCOPES.join(' '),
      aud: TOKEN_URI,
      iat: now / 1000,
      exp: now / 1000 + 3600,
    });
    expect(verify('sha256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature!, 'base64url'))).toBe(true);
  });

  it('does not verify against another key', () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey;
    const jwt = serviceAccountAssertion(parseServiceAccountKey(keyFile()), { subject: SUBJECT, scopes: SCOPES });
    const [header, claims, signature] = jwt.split('.');
    expect(verify('sha256', Buffer.from(`${header}.${claims}`), other, Buffer.from(signature!, 'base64url'))).toBe(false);
  });
});

describe('the token exchange', () => {
  it('posts a jwt-bearer grant to the key token_uri through the outbound guard', async () => {
    await read();

    expect(tokenCalls()).toHaveLength(1);
    const exchange = tokenCalls()[0]!;
    expect(exchange.method).toBe('POST');
    expect(exchange.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(exchange.guard).toMatchObject({ allowPrivateAddresses: false });
    const form = new URLSearchParams(exchange.body);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    expect(decode(form.get('assertion')!.split('.')[1]!)).toMatchObject({ sub: SUBJECT, aud: TOKEN_URI });
    // The private key never leaves the process.
    expect(exchange.body).not.toContain('PRIVATE KEY');

    expect(calls.at(-1)!.headers.authorization).toBe('Bearer token-1');
  });

  it('caches the token across reads and writes', async () => {
    await read();
    await read();
    expect((await disable()).ok).toBe(true);
    expect(tokenCalls()).toHaveLength(1);
  });

  it('refreshes the token 60 seconds before it expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.UTC(2026, 11, 4, 9, 0, 0);
    vi.setSystemTime(start);
    await read();

    // 58 minutes on: still more than a minute left.
    vi.setSystemTime(start + 58 * 60_000);
    await read();
    expect(tokenCalls()).toHaveLength(1);

    // 59 minutes and a second on: inside the last minute, so a new one.
    vi.setSystemTime(start + 59 * 60_000 + 1000);
    await read();
    expect(tokenCalls()).toHaveLength(2);
    expect(calls.at(-1)!.headers.authorization).toBe('Bearer token-2');
  });

  it('uses the lifetime Google states', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.UTC(2026, 11, 4, 9, 0, 0);
    vi.setSystemTime(start);
    responder = answering(() => ({ status: 200, body: { access_token: `token-${++issued}`, expires_in: 300 } }));
    await read();
    vi.setSystemTime(start + 4 * 60_000 + 1000);
    await read();
    expect(tokenCalls()).toHaveLength(2);
  });

  it('keeps a token per subject and per key', async () => {
    await read();
    await read(config(keyFile(), document({ auth: { type: 'google_service_account', subject: 'other@acme.test', scopes: SCOPES } })));
    const rotated = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    await read(config(keyFile({ private_key: rotated })));
    expect(tokenCalls()).toHaveLength(3);
  });
});

describe('token endpoint failures', () => {
  it('reads 400 invalid_grant as a refused credential, never retried, never echoing the body', async () => {
    responder = answering(() => ({
      status: 400,
      body: { error: 'invalid_grant', error_description: `Invalid email or User ID ${PEM.slice(30, 60)}` },
    }));

    const result = await disable();
    expect(result).toMatchObject({ ok: false, failure: 'unauthorized' });
    expect(result.message).toBe(
      'Google token endpoint answered HTTP 400 (invalid_grant) for service account syntra@acme-iam.iam.gserviceaccount.com. ' +
        'Check that admin@acme.test is an active user and that the key has not been deleted.',
    );
    expect(result.message).not.toContain('Invalid email');

    await expect(read()).rejects.toThrow(/HTTP 400 \(invalid_grant\)/);
    // One exchange per attempt: neither the write nor the read asked again.
    expect(tokenCalls()).toHaveLength(2);
  });

  it('names the client ID to authorize for unauthorized_client', async () => {
    responder = answering(() => ({ status: 401, body: { error: 'unauthorized_client' } }));
    const result = await disable();
    expect(result).toMatchObject({ ok: false, failure: 'unauthorized' });
    expect(result.message).toContain('Authorize client ID 1234567890');
  });

  it('reads a 5xx as transient, and a read asks again', async () => {
    responder = answering(() => ({ status: 503, body: null }));
    expect(await disable()).toMatchObject({ ok: false, failure: 'transient' });

    calls = [];
    let attempt = 0;
    responder = answering(() =>
      ++attempt < 3
        ? { status: 502, body: null }
        : { status: 200, body: { access_token: 'late-token', expires_in: 3600 } },
    );
    await read();
    expect(tokenCalls()).toHaveLength(3);
    expect(calls.at(-1)!.headers.authorization).toBe('Bearer late-token');
  });

  it('reads a 429 as throttled, with the wait Google asked for', async () => {
    responder = answering(() => ({ status: 429, body: null, headers: { 'retry-after': '7' } }));
    expect(await disable()).toMatchObject({ ok: false, failure: 'throttled', retryAfterMs: 7000 });
  });

  it('reads a 200 without a token as transient', async () => {
    responder = answering(() => ({ status: 200, body: { token_type: 'Bearer' } }));
    expect(await disable()).toMatchObject({ ok: false, failure: 'transient' });
  });

  it('fails the connection test with the same message', async () => {
    responder = answering(() => ({ status: 400, body: { error: 'invalid_grant' } }));
    const result = await httpTargetConnector.test(config());
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/^Google token endpoint answered HTTP 400 \(invalid_grant\)/);
  });
});

describe('the key in the vault', () => {
  it('says the key is missing when the vault holds nothing usable', async () => {
    const result = await disable(config('  '));
    expect(result).toEqual({
      ok: false,
      failure: 'unauthorized',
      message: 'Google service-account key is missing from the vault. Save the whole JSON key file as the credential.',
    });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['a client secret, not JSON', 'not-a-key', 'is not valid JSON'],
    ['a JSON array', '[]', 'is not a JSON object'],
    ['another kind of key', keyFile({ type: 'authorized_user' }), 'has type "authorized_user"'],
    ['no client_email', keyFile({ client_email: undefined }), 'has no "client_email"'],
    ['no private_key', keyFile({ private_key: '' }), 'has no "private_key"'],
    ['a broken private_key', keyFile({ private_key: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n' }), 'unreadable "private_key"'],
    ['an http token_uri', keyFile({ token_uri: 'http://oauth2.googleapis.com/token' }), 'does not start with https://'],
  ])('refuses %s without a request', async (_, credential, problem) => {
    const result = await disable(config(credential));
    expect(result).toMatchObject({ ok: false, failure: 'unauthorized' });
    expect(result.message).toContain(problem);
    expect(result.message).not.toContain('BEGIN');
    expect(calls).toHaveLength(0);
  });

  it('refuses a placeholder subject without a request', async () => {
    const doc = document({ auth: { type: 'google_service_account', subject: '{adminEmail}', scopes: SCOPES } });
    const result = await disable(config(keyFile(), doc));
    expect(result).toMatchObject({ ok: false, failure: 'rejected' });
    expect(result.message).toBe(
      'Admin to impersonate "{adminEmail}" is not an email address. Set auth.subject to a Google Workspace admin.',
    );
    expect(calls).toHaveLength(0);
  });
});

describe('isServiceAccountSubject', () => {
  it.each(['admin@acme.test', 'first.last@mail.acme.test', 'a+b@x.io'])('accepts %j', (subject) => {
    expect(isServiceAccountSubject(subject)).toBe(true);
  });

  it.each([
    '{adminEmail}',
    'admin',
    'admin@',
    '@acme.test',
    'admin@acme',
    'admin@.test',
    'admin@acme.',
    'a@b@acme.test',
    'admin @acme.test',
    'admin@acme.test ',
    ' ',
    '',
    `${'a'.repeat(65)}@acme.test`,
    `admin@${'a'.repeat(250)}.test`,
  ])('refuses %j', (subject) => {
    expect(isServiceAccountSubject(subject)).toBe(false);
  });

  it('answers an adversarial string at once', () => {
    const started = performance.now();
    expect(isServiceAccountSubject('!@!.' + '!.'.repeat(50_000))).toBe(false);
    expect(isServiceAccountSubject('a'.repeat(100_000) + '@')).toBe(false);
    expect(performance.now() - started).toBeLessThan(50);
  });
});

describe('the document', () => {
  it('ships Google Workspace on a service account', () => {
    const parsed = httpConnectorDocument.parse(googleWorkspaceDocument);
    expect(parsed.auth).toEqual({
      type: 'google_service_account',
      subject: '{adminEmail}',
      scopes: SCOPES,
    });
  });

  it('refuses a service account without scopes or subject', () => {
    const issues = (auth: unknown) =>
      httpConnectorDocument.safeParse({ ...document(), auth }).error?.issues.map((i) => i.path.join('.')) ?? [];
    expect(issues({ type: 'google_service_account', subject: SUBJECT, scopes: [] })).toContain('auth.scopes');
    expect(issues({ type: 'google_service_account', scopes: SCOPES })).toContain('auth.subject');
    expect(issues({ type: 'google_service_account', subject: SUBJECT, scopes: ['a b'] })).toContain('auth.scopes.0');
  });
});

describe('oauth2 token failures', () => {
  it('reads a refused client secret as unauthorized, not transient', async () => {
    responder = (call) =>
      call.url === 'https://login.example.com/token' ? { status: 401, body: { error: 'invalid_client' } } : { status: 200, body: {} };
    const result = await disable(
      config('a-secret', document({ auth: { type: 'oauth2', tokenUrl: 'https://login.example.com/token', clientId: 'c-1' } })),
    );
    expect(result).toEqual({ ok: false, failure: 'unauthorized', message: 'the token endpoint answered HTTP 401' });
  });
});
