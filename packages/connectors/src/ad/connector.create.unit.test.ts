import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `create_account` against an in-memory stand-in for `ldapts`'s Client: an
 * interrupted create, retried, must finish the steps the first attempt did not
 * reach. The Samba suite covers the same case for real when it is running.
 */
interface Entry {
  dn: string;
  entryUUID: string;
  attributes: Record<string, string | string[]>;
}

type Change = { modification: { type: string; values: unknown[] } };

const directory: {
  entries: Entry[];
  modifies: { dn: string; types: string[] }[];
  /** A modify whose first change is one of these fails, once each. */
  failOn: string[];
} = { entries: [], modifies: [], failOn: [] };

// The stubbed client never resolves anything, but the address check before
// it does: a private address, which an Active Directory target may reach.
vi.mock('node:dns/promises', async (importOriginal) =>
  (await import('../testing/stub-dns.js')).stubDns(await importOriginal(), {
    'dc.acme.test': [{ address: '10.0.0.5', family: 4 }],
  }),
);

vi.mock('ldapts', async (importOriginal) => {
  const original = await importOriginal<typeof import('ldapts')>();
  class Client {
    async startTLS() {}
    async bind() {}
    async unbind() {}
    async search(_base: string, options: { filter: string }) {
      const name = /sAMAccountName=([^)]+)\)/.exec(options.filter)?.[1];
      const matched = directory.entries.filter((e) => name === undefined || e.attributes.sAMAccountName === name);
      return {
        searchEntries: matched.map((e) => ({ dn: e.dn, entryUUID: e.entryUUID, ...e.attributes })),
      };
    }
    async add(dn: string, attributes: Record<string, string | string[]>) {
      directory.entries.push({ dn, entryUUID: `uuid-${directory.entries.length + 1}`, attributes: { ...attributes } });
    }
    async modify(dn: string, change: Change | Change[]) {
      const changes = Array.isArray(change) ? change : [change];
      const types = changes.map((c) => c.modification.type);
      const failing = directory.failOn.indexOf(types[0]!);
      if (failing !== -1) {
        directory.failOn.splice(failing, 1);
        throw Object.assign(new Error('the server is busy'), { name: 'BusyError' });
      }
      directory.modifies.push({ dn, types });
      const entry = directory.entries.find((e) => e.dn === dn);
      for (const c of changes) {
        if (entry && c.modification.type !== 'unicodePwd') {
          entry.attributes[c.modification.type] = c.modification.values.map(String);
        }
      }
    }
  }
  return { ...original, Client };
});

const { adTargetConnector } = await import('./connector.js');
const { UAC_NORMAL_ENABLED } = await import('./uac.js');

const config = {
  url: 'ldaps://dc.acme.test',
  tlsMode: 'ldaps' as const,
  bindDn: 'CN=svc,DC=acme,DC=test',
  bindPassword: 'x',
  baseDn: 'OU=Staff,DC=acme,DC=test',
  entitlementSearchBase: 'OU=Groups,DC=acme,DC=test',
  archiveContainer: 'OU=Archive,DC=acme,DC=test',
  anchorAttribute: 'entryUUID',
};

const create = {
  op: 'create_account' as const,
  actionId: 'act-1',
  correlationKey: 'ann',
  attributes: {},
  enabled: true,
  initialPassword: 'Initial-Password-1',
};

beforeEach(() => {
  directory.entries = [];
  directory.modifies = [];
  directory.failOn = [];
});

describe('adTargetConnector create_account retry', () => {
  it('sets the password and enables an account whose first attempt stopped after the add', async () => {
    directory.failOn = ['unicodePwd'];
    const first = await adTargetConnector.write(config, create);
    expect(first).toMatchObject({ ok: false, failure: 'transient', anchor: 'uuid-1' });
    expect(directory.entries).toHaveLength(1);
    expect(directory.modifies).toEqual([]);

    const retried = await adTargetConnector.write(config, create);
    expect(retried).toMatchObject({ ok: true, anchor: 'uuid-1' });
    expect(retried.message).toMatch(/adopted/);
    expect(directory.entries).toHaveLength(1);
    expect(directory.modifies.map((m) => m.types)).toEqual([['unicodePwd'], ['userAccountControl']]);
    expect(directory.entries[0]!.attributes.userAccountControl).toEqual([String(UAC_NORMAL_ENABLED)]);
  });

  it('enables an account whose first attempt stopped after the password', async () => {
    directory.failOn = ['userAccountControl'];
    expect(await adTargetConnector.write(config, create)).toMatchObject({ ok: false, failure: 'transient' });

    const retried = await adTargetConnector.write(config, create);
    expect(retried).toMatchObject({ ok: true, anchor: 'uuid-1' });
    expect(directory.entries[0]!.attributes.userAccountControl).toEqual([String(UAC_NORMAL_ENABLED)]);
  });

  it('leaves an adopted account disabled when it is to start disabled', async () => {
    directory.failOn = ['unicodePwd'];
    await adTargetConnector.write(config, { ...create, enabled: false });
    const retried = await adTargetConnector.write(config, { ...create, enabled: false });
    expect(retried).toMatchObject({ ok: true });
    expect(directory.modifies.map((m) => m.types)).toEqual([['unicodePwd']]);
  });

  it('still refuses an account another action created', async () => {
    directory.failOn = ['unicodePwd'];
    await adTargetConnector.write(config, create);
    const other = await adTargetConnector.write(config, { ...create, actionId: 'act-2' });
    expect(other).toMatchObject({ ok: false, failure: 'conflict' });
    expect(directory.modifies).toEqual([]);
  });
});
