import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CONNECTOR_DOCUMENTS, gitlabDocument } from './documents/index.js';
import { httpConnectorDocument, type HttpConnectorDocument } from './document.js';
import { httpTargetConnector } from './connector.js';
import { readRetry } from './client.js';
import { FakeGitLab } from '../testing/fake-gitlab.js';
import { certifyTargetConnector } from '../testing/target-connector-certification.js';
import { capabilitiesForTarget } from '../capabilities.js';

let gl: FakeGitLab;

vi.mock('../net/guarded-fetch.js', () => ({
  guardedFetch: () => async (url: string | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const answer = gl.handle({
      url: String(url),
      method: init?.method ?? 'GET',
      headers,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return new Response(answer.body === null ? null : JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/json', ...(answer.headers ?? {}) },
    });
  },
}));

const TOKEN = 'test-token';

const document = (over: Partial<HttpConnectorDocument> = {}): HttpConnectorDocument => ({
  ...gitlabDocument,
  baseUrl: 'https://gitlab.example.test/api/v4',
  ...over,
});

const config = (doc: HttpConnectorDocument = document()) => ({ document: doc, bindPassword: TOKEN });

const collect = async <T>(source: AsyncIterable<T>): Promise<T[]> => {
  const out: T[] = [];
  for await (const item of source) out.push(item);
  return out;
};

const create = (over: Partial<{ actionId: string; correlationKey: string; enabled: boolean; mail: string }> = {}) => ({
  op: 'create_account' as const,
  actionId: over.actionId ?? 'act-create-1',
  correlationKey: over.correlationKey ?? 'jdoe',
  attributes: {
    displayName: ['Jane Doe'],
    mail: [over.mail ?? 'jane.doe@example.test'],
  },
  enabled: over.enabled ?? true,
  initialPassword: 'test-password-1',
});

const requestLine = (r: { method: string; url: string }) => `${r.method} ${new URL(r.url).pathname}`;

let waits: number[];

beforeEach(() => {
  gl = new FakeGitLab(TOKEN);
  waits = [];
  vi.spyOn(readRetry, 'sleep').mockImplementation(async (ms) => {
    waits.push(ms);
  });
});

describe('the GitLab document', () => {
  it('is offered by the console and validates against the schema', () => {
    expect(BUILTIN_CONNECTOR_DOCUMENTS.gitlab).toBe(gitlabDocument);
    const parsed = httpConnectorDocument.parse(gitlabDocument);
    expect(parsed.account.list.paging).toEqual({ style: 'link' });
    expect(parsed.auth).toEqual({ type: 'header', header: 'PRIVATE-TOKEN', prefix: '' });
  });

  it('advertises create, update, disable, groups and complete read-back, and no delete', () => {
    expect(capabilitiesForTarget('httpJson', config())).toMatchObject({
      createAccount: true,
      updateAccount: true,
      disableAccount: true,
      manageEntitlements: true,
      readBack: true,
      deleteAccount: false,
    });
  });
});

describe('GitLab through the document-driven connector', () => {
  it('reads every user with keyset paging through the Link header, and leaves bots out', async () => {
    for (let i = 0; i < 250; i += 1) gl.seedUser({ username: `user${String(i).padStart(3, '0')}` });
    gl.seedUser({ username: 'project_42_bot', bot: true });

    const records = await collect(httpTargetConnector.read(config()));

    expect(records).toHaveLength(250);
    expect(records.some((r) => r.dn === 'project_42_bot')).toBe(false);
    const pages = gl.requests.map((r) => new URL(r.url).searchParams);
    expect(pages).toHaveLength(3);
    expect(Object.fromEntries(pages[0]!)).toEqual({
      pagination: 'keyset',
      order_by: 'id',
      sort: 'asc',
      per_page: '100',
      humans: 'true',
    });
    expect(pages.map((p) => p.get('id_after'))).toEqual([null, '100', '200']);
  });

  it('reads state as enabled: only active is enabled', async () => {
    gl.seedUser({ username: 'active' });
    gl.seedUser({ username: 'blocked', state: 'blocked' });
    gl.seedUser({ username: 'dormant', state: 'deactivated' });

    const records = await collect(httpTargetConnector.read(config()));

    expect(Object.fromEntries(records.map((r) => [r.dn, r.attributes.enabled]))).toEqual({
      active: ['true'],
      blocked: ['false'],
      dormant: ['false'],
    });
  });

  it('creates a confirmed user with the marker in note, looking the username up first', async () => {
    const result = await httpTargetConnector.write(config(), create());

    expect(result).toMatchObject({ ok: true });
    const user = [...gl.users.values()].find((u) => u.username === 'jdoe');
    expect(user).toMatchObject({
      name: 'Jane Doe',
      email: 'jane.doe@example.test',
      note: 'act-create-1',
      state: 'active',
      password: 'test-password-1',
    });
    expect(result.ok && result.anchor).toBe(String(user?.id));
    expect(gl.requests.map(requestLine)).toEqual(['GET /api/v4/users', 'POST /api/v4/users']);
    expect(new URL(gl.requests[0]!.url).searchParams.get('username')).toBe('jdoe');
    expect(gl.requests[1]!.body).toMatchObject({ skip_confirmation: true });
  });

  it('creates a pre-hire account and then blocks it', async () => {
    const result = await httpTargetConnector.write(config(), create({ enabled: false }));

    expect(result).toMatchObject({ ok: true });
    const user = [...gl.users.values()].find((u) => u.username === 'jdoe');
    expect(user?.state).toBe('blocked');
    expect(gl.requests.map(requestLine).at(-1)).toBe(`POST /api/v4/users/${user?.id}/block`);
  });

  it('adopts the account a lost-response create made, and still blocks a pre-hire', async () => {
    const first = await httpTargetConnector.write(config(), create({ enabled: false }));
    const user = [...gl.users.values()].find((u) => u.username === 'jdoe');
    if (user) user.state = 'active'; // the first attempt's block was lost

    const retried = await httpTargetConnector.write(config(), create({ enabled: false }));

    expect(retried).toMatchObject({ ok: true, anchor: first.ok ? first.anchor : 'none' });
    expect(user?.state).toBe('blocked');
    expect(gl.users.size).toBe(1);
  });

  it('refuses to adopt a user Syntra did not create', async () => {
    gl.seedUser({ username: 'jdoe', note: 'Created by hand for the pilot' });

    const result = await httpTargetConnector.write(config(), create());

    expect(result).toMatchObject({ ok: false, failure: 'conflict' });
    expect(gl.users.size).toBe(1);
  });

  it("classifies a 409 for a taken email as a conflict, with GitLab's message", async () => {
    gl.seedUser({ username: 'someone', email: 'jane.doe@example.test' });

    const result = await httpTargetConnector.write(config(), create());

    expect(result).toEqual({
      ok: false,
      failure: 'conflict',
      message: 'the target answered HTTP 409: Email has already been taken',
    });
  });

  it('updates the name and never sends email, which GitLab only changes to a secondary address', async () => {
    const user = gl.seedUser({ username: 'jdoe', name: 'Jane Doe' });

    const result = await httpTargetConnector.write(config(), {
      op: 'update_account',
      actionId: 'a-up',
      anchor: String(user.id),
      attributes: { displayName: ['Jane Smith'], mail: ['jane.smith@example.test'] },
    });

    expect(result).toMatchObject({ ok: true });
    expect(user).toMatchObject({ name: 'Jane Smith', email: 'jdoe@example.test', note: null });
    expect(gl.requests.map((r) => r.body)).toEqual([{ name: 'Jane Smith' }]);
  });

  it('renames, blocks and unblocks by id', async () => {
    const user = gl.seedUser({ username: 'jdoe' });
    const anchor = String(user.id);

    expect(
      await httpTargetConnector.write(config(), {
        op: 'rename_account',
        actionId: 'a-rn',
        anchor,
        correlationKey: 'jdoe2',
      } as never),
    ).toMatchObject({ ok: true });
    expect(user.username).toBe('jdoe2');

    expect(
      await httpTargetConnector.write(config(), { op: 'disable_account', actionId: 'a-dis', anchor, reason: 'leaver' }),
    ).toMatchObject({ ok: true });
    expect(user.state).toBe('blocked');

    expect(await httpTargetConnector.write(config(), { op: 'enable_account', actionId: 'a-en', anchor })).toMatchObject({
      ok: true,
    });
    expect(user.state).toBe('active');
    expect(gl.requests.slice(1).map(requestLine)).toEqual([
      `POST /api/v4/users/${anchor}/block`,
      `POST /api/v4/users/${anchor}/unblock`,
    ]);
  });

  it("reports GitLab's refusal to unblock a deactivated user", async () => {
    const user = gl.seedUser({ username: 'dormant', state: 'deactivated' });

    const result = await httpTargetConnector.write(config(), {
      op: 'enable_account',
      actionId: 'a-en',
      anchor: String(user.id),
    });

    expect(result).toEqual({
      ok: false,
      failure: 'unauthorized',
      message: 'the target answered HTTP 403: 403 Forbidden - Deactivated users cannot be unblocked by the API',
    });
    expect(user.state).toBe('deactivated');
  });

  it('lists groups by full path and reads, grants and revokes direct membership', async () => {
    const group = gl.seedGroup('platform/infra', 'Platform / Infra');
    const user = gl.seedUser({ username: 'jdoe' });
    const anchor = String(user.id);

    expect(await collect(httpTargetConnector.listEntitlements(config()))).toEqual([
      { externalId: String(group.id), dn: String(group.id), type: 'group', displayName: 'platform/infra', description: '' },
    ]);

    expect(
      await httpTargetConnector.write(config(), {
        op: 'grant_entitlement',
        actionId: 'a-g',
        anchor,
        entitlementId: String(group.id),
      } as never),
    ).toMatchObject({ ok: true });
    expect(gl.members.get(group.id)?.get(user.id)).toBe(30);
    expect(gl.requests.at(-1)?.body).toEqual({ user_id: user.id, access_level: 30 });
    expect(await httpTargetConnector.readEntitlementMembers(config(), String(group.id))).toEqual([anchor]);

    expect(
      await httpTargetConnector.write(config(), {
        op: 'revoke_entitlement',
        actionId: 'a-r',
        anchor,
        entitlementId: String(group.id),
      } as never),
    ).toMatchObject({ ok: true });
    const revoke = new URL(gl.requests.at(-1)!.url);
    expect(`${gl.requests.at(-1)!.method} ${revoke.pathname}`).toBe(`DELETE /api/v4/groups/${group.id}/members/${anchor}`);
    expect(revoke.searchParams.get('skip_subresources')).toBe('true');
    expect(await httpTargetConnector.readEntitlementMembers(config(), String(group.id))).toEqual([]);
  });

  it('reads a group membership of more than one page', async () => {
    const group = gl.seedGroup('big');
    for (let i = 0; i < 230; i += 1) gl.members.get(group.id)?.set(gl.seedUser({ username: `m${i}` }).id, 30);

    const members = await httpTargetConnector.readEntitlementMembers(config(), String(group.id));

    expect(members).toHaveLength(230);
  });

  it('waits out a throttled read instead of failing the run', async () => {
    gl.seedUser({ username: 'jdoe' });
    gl.throttleNext = 2;

    const records = await collect(httpTargetConnector.read(config()));

    expect(records).toHaveLength(1);
    expect(waits).toEqual([1000, 1000]);
  });

  it('previews the first accounts in the connection test', async () => {
    gl.seedUser({ username: 'jdoe', name: 'Jane Doe' });

    const tested = await httpTargetConnector.test(config());

    expect(tested.ok).toBe(true);
    expect(tested.preview?.accounts).toEqual([
      {
        anchor: expect.any(String),
        name: 'jdoe',
        enabled: true,
        attributes: expect.objectContaining({ displayName: ['Jane Doe'], enabled: ['true'] }),
      },
    ]);
  });

  it('reports a refused token as such', async () => {
    const tested = await httpTargetConnector.test({ document: document(), bindPassword: 'wrong' });
    expect(tested).toMatchObject({ ok: false, message: 'the credential was refused' });
  });

  it('passes the shared certification contract, with groups', async () => {
    const group = gl.seedGroup('engineering', 'Engineering');
    const id = String(group.id);
    const report = await certifyTargetConnector({
      name: 'GitLab',
      connector: httpTargetConnector,
      config: config(),
      create: create({ actionId: 'cert-gl-create', correlationKey: 'cert.user' }),
      update: (anchor) => ({
        op: 'update_account',
        actionId: 'cert-gl-update',
        anchor,
        attributes: { displayName: ['Certified User'] },
      }),
      entitlement: {
        id,
        grant: (anchor) => ({ op: 'grant_entitlement', actionId: 'cert-gl-grant', anchor, entitlementId: id }) as never,
        revoke: (anchor) => ({ op: 'revoke_entitlement', actionId: 'cert-gl-revoke', anchor, entitlementId: id }) as never,
      },
      disable: (anchor) => ({ op: 'disable_account', actionId: 'cert-gl-disable', anchor, reason: 'certification' }),
      missingAnchor: '999999',
      assertUpdated: (observed) => {
        expect(observed.account?.attributes.displayName).toEqual(['Certified User']);
      },
    });
    expect(report.checks).toContain('revoke-read-back');
    expect(report.checks).toContain('disable-read-back');
    expect(report.checks).toContain('missing-object');
  });
});
