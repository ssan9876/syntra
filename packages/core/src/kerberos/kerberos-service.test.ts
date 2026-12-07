import { randomBytes, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import { localMasterKeyProvider } from '../vault/master-key.js';
import { addRule, loadPolicy } from '../policy/policy-service.js';
import { evaluateNegotiate, type NegotiateRule } from '../policy/negotiate.js';
import { previewRuleImpact } from '../policy/impact.js';
import {
  getKerberosSettings,
  kerberosEnabled,
  loadKerberosForSignIn,
  rememberKerberosAuthenticator,
  removeKerberosKeys,
  resolveKerberosPrincipal,
  saveKerberosSettings,
  storeKerberosKeys,
  type KerberosSettingsInput,
} from './kerberos-service.js';

const provider = localMasterKeyProvider(Buffer.alloc(32, 7));
const REALM = 'CORP.EXAMPLE.COM';
const SPN = 'HTTP/sso.corp.example.com';

let tenantId: string;
let sourceId: string;

async function source(name: string, loginAttribute: string): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const s = await tx.directorySource.create({
      data: { tenantId, name, type: 'ldap', config: {}, secretName: `src:${name}` },
    });
    await tx.attributeMapping.create({
      data: { tenantId, sourceId: s.id, objectType: 'user', sourceAttribute: loginAttribute, targetField: 'login', isCorrelation: true },
    });
    return s.id;
  });
}

async function user(login: string, over: { sourceId?: string | null; status?: string } = {}): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const u = await tx.user.create({
      data: {
        tenantId,
        login,
        email: `${login.replace(/@.*/, '')}@example.com`,
        displayName: login,
        status: over.status ?? 'active',
        sourceId: over.sourceId === undefined ? sourceId : over.sourceId,
        sourceAnchor: over.sourceId === null ? null : randomBytes(8).toString('hex'),
      },
    });
    return u.id;
  });
}

const settings = (over: Partial<KerberosSettingsInput> = {}): KerberosSettingsInput => ({
  enabled: false,
  realm: REALM,
  servicePrincipal: SPN,
  directorySourceId: sourceId,
  matchBy: 'samAccountName',
  ...over,
});

const key = (over: Partial<{ principal: string; realm: string; kvno: number; etype: number; key: Buffer }> = {}) => ({
  principal: SPN,
  realm: REALM,
  kvno: 3,
  etype: 18,
  key: randomBytes(32),
  ...over,
});

beforeEach(async () => {
  await resetDatabase();
  const t = await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } });
  tenantId = t.id;
  sourceId = await source('Corp AD', 'sAMAccountName');
});

describe('Windows sign-in settings', () => {
  it('starts off, and cannot be turned on without a keytab', async () => {
    await withTenant(tenantId, async (tx) => {
      expect(await getKerberosSettings(tx)).toBeNull();
      expect(await kerberosEnabled(tx)).toBe(false);
      await saveKerberosSettings(tx, settings());
      await expect(saveKerberosSettings(tx, settings({ enabled: true }))).rejects.toThrow(/Upload a keytab/);
    });
  });

  it('upper-cases the realm and refuses malformed names', async () => {
    await withTenant(tenantId, async (tx) => {
      expect((await saveKerberosSettings(tx, settings({ realm: 'corp.example.com' }))).realm).toBe(REALM);
      await expect(saveKerberosSettings(tx, settings({ realm: 'CORP EXAMPLE' }))).rejects.toThrow(/Realm/);
      await expect(saveKerberosSettings(tx, settings({ servicePrincipal: 'HTTP/sso@CORP' }))).rejects.toThrow(/Service principal/);
      await expect(saveKerberosSettings(tx, settings({ servicePrincipal: 'sso.corp.example.com' }))).rejects.toThrow(/Service principal/);
    });
  });

  it('keeps the keys sealed and reports only their versions and enctypes', async () => {
    const stored = key();
    const saved = await withTenant(tenantId, async (tx) => {
      await saveKerberosSettings(tx, settings());
      await storeKerberosKeys(tx, provider, [stored, key({ kvno: 2, etype: 17, key: randomBytes(16) })]);
      return saveKerberosSettings(tx, settings({ enabled: true }));
    });
    expect(saved.enabled).toBe(true);
    expect(saved.keys).toEqual([
      { principal: SPN, realm: REALM, kvno: 3, etype: 18 },
      { principal: SPN, realm: REALM, kvno: 2, etype: 17 },
    ]);
    expect(JSON.stringify(saved)).not.toContain(stored.key.toString('base64'));
    const row = await withTenant(tenantId, (tx) => tx.kerberosConfig.findFirstOrThrow());
    expect(JSON.stringify(row)).not.toContain(stored.key.toString('base64'));

    const loaded = await loadKerberosForSignIn(tenantId, provider);
    expect(loaded?.keys[0]?.key.equals(stored.key)).toBe(true);
  });

  it('refuses a keytab with no keys, and turning on with keys for another principal', async () => {
    await withTenant(tenantId, async (tx) => {
      await saveKerberosSettings(tx, settings());
      await expect(storeKerberosKeys(tx, provider, [])).rejects.toThrow(/no AES keys/);
      await storeKerberosKeys(tx, provider, [key({ principal: 'HTTP/other.corp.example.com' })]);
      await expect(saveKerberosSettings(tx, settings({ enabled: true }))).rejects.toThrow(/No keytab key/);
    });
  });

  it('refuses a directory source that does not map the matched attribute to Login', async () => {
    const mailSource = await source('Mail-keyed AD', 'mail');
    await withTenant(tenantId, async (tx) => {
      await saveKerberosSettings(tx, settings());
      await storeKerberosKeys(tx, provider, [key()]);
      await expect(
        saveKerberosSettings(tx, settings({ enabled: true, directorySourceId: mailSource })),
      ).rejects.toThrow(/does not map sAMAccountName to Login/);
      await expect(
        saveKerberosSettings(tx, settings({ enabled: true, matchBy: 'userPrincipalName' })),
      ).rejects.toThrow(/does not map userPrincipalName to Login/);
    });
  });

  it('removing the keytab turns Windows sign-in off', async () => {
    await withTenant(tenantId, async (tx) => {
      await saveKerberosSettings(tx, settings());
      await storeKerberosKeys(tx, provider, [key()]);
      await saveKerberosSettings(tx, settings({ enabled: true }));
      const after = await removeKerberosKeys(tx);
      expect(after).toMatchObject({ enabled: false, keys: [] });
      expect(await tx.secret.count()).toBe(0);
    });
    expect(await loadKerberosForSignIn(tenantId, provider)).toBeNull();
  });
});

describe('resolveKerberosPrincipal', () => {
  const resolve = (name: string[], over: Partial<{ realm: string; matchBy: 'samAccountName' | 'userPrincipalName'; directorySourceId: string }> = {}) =>
    withTenant(tenantId, (tx) =>
      resolveKerberosPrincipal(
        tx,
        { realm: REALM, directorySourceId: over.directorySourceId ?? sourceId, matchBy: over.matchBy ?? 'samAccountName' },
        { name, realm: over.realm ?? REALM },
      ),
    );

  it('finds the one active account from the configured source, ignoring case', async () => {
    const id = await user('jdoe');
    expect(await resolve(['JDoe'])).toEqual({ ok: true, userId: id, login: 'jdoe' });
  });

  it('refuses no match, a local account, another source and an inactive account', async () => {
    const other = await source('Other AD', 'sAMAccountName');
    await user('local', { sourceId: null });
    await user('elsewhere', { sourceId: other });
    await user('leaver', { status: 'inactive' });
    expect(await resolve(['nobody'])).toMatchObject({ ok: false, reason: 'no_match' });
    expect(await resolve(['local'])).toMatchObject({ ok: false, reason: 'local_account' });
    expect(await resolve(['elsewhere'])).toMatchObject({ ok: false, reason: 'other_source' });
    expect(await resolve(['leaver'])).toMatchObject({ ok: false, reason: 'inactive' });
  });

  it('refuses machine, service and enterprise names, and another realm', async () => {
    await user('jdoe');
    expect(await resolve(['WS01$'])).toMatchObject({ ok: false, reason: 'unsupported_name' });
    expect(await resolve(['HTTP', 'sso.corp.example.com'])).toMatchObject({ ok: false, reason: 'unsupported_name' });
    expect(await resolve(['jdoe@corp.example.com'])).toMatchObject({ ok: false, reason: 'unsupported_name' });
    expect(await resolve(['jdoe'], { realm: 'OTHER.EXAMPLE.COM' })).toMatchObject({ ok: false, reason: 'wrong_realm' });
  });

  it('refuses when the source no longer maps the attribute to Login', async () => {
    await user('jdoe');
    await withTenant(tenantId, (tx) =>
      tx.attributeMapping.updateMany({ where: { sourceId }, data: { sourceAttribute: 'mail' } }),
    );
    expect(await resolve(['jdoe'])).toMatchObject({ ok: false, reason: 'source_unusable' });
  });

  it('matches user@realm against a userPrincipalName login', async () => {
    const upnSource = await source('UPN AD', 'userPrincipalName');
    const id = await user('jdoe@corp.example.com', { sourceId: upnSource });
    expect(await resolve(['jdoe'], { matchBy: 'userPrincipalName', directorySourceId: upnSource })).toMatchObject({ ok: true, userId: id });
    expect(await resolve(['jdoe@corp.example.com'], { matchBy: 'userPrincipalName', directorySourceId: upnSource })).toMatchObject({ ok: true, userId: id });
  });
});

describe('rememberKerberosAuthenticator', () => {
  it('accepts a digest once, and clears expired ones', async () => {
    const digest = 'a'.repeat(64);
    const later = new Date(Date.now() + 60_000);
    expect(await rememberKerberosAuthenticator(tenantId, digest, later)).toBe(true);
    expect(await rememberKerberosAuthenticator(tenantId, digest, later)).toBe(false);
    await rememberKerberosAuthenticator(tenantId, 'b'.repeat(64), new Date(Date.now() - 1000));
    await rememberKerberosAuthenticator(tenantId, 'c'.repeat(64), later);
    const left = await withTenant(tenantId, (tx) => tx.kerberosReplay.findMany({ orderBy: { digest: 'asc' } }));
    expect(left.map((r) => r.digest[0])).toEqual(['a', 'c']);
  });
});

describe('Windows sign-in policy rules', () => {
  it('load apart from authorization rules and cannot carry user conditions', async () => {
    const loaded = await withTenant(tenantId, async (tx) => {
      const saved = await addRule(tx, { name: 'office', outcome: 'kerberos', ipRanges: ['10.0.0.0/8'] });
      expect(saved.outcome).toBe('kerberos');
      await addRule(tx, { name: 'mfa', outcome: 'require_mfa' });
      await expect(
        addRule(tx, { name: 'bad', outcome: 'kerberos', groupIds: [randomUUID()] }),
      ).rejects.toThrow(/group membership/);
      await expect(addRule(tx, { name: 'bad', outcome: 'kerberos', factorType: 'totp' })).rejects.toThrow(/factor/);
      await expect(previewRuleImpact(tx, { name: 'x', outcome: 'kerberos' })).rejects.toThrow(/no impact preview/);
      return loadPolicy(tx);
    });
    expect(loaded.negotiate.map((r) => r.name)).toEqual(['office']);
    expect(loaded.rules.map((r) => r.outcome)).toEqual(['require_mfa']);
    expect(loaded.routes).toEqual([]);
  });

  it('match only when every condition can be decided and holds', () => {
    const rule: NegotiateRule = {
      id: 'r', name: 'office', enabled: true, position: 1, applicationIds: [],
      ipRanges: ['10.0.0.0/8'], devicePlatforms: ['windows'], countries: [],
      daysOfWeek: [], startMinute: null, endMinute: null, timezone: null,
    };
    const ctx = {
      applicationId: null,
      sourceIp: '10.1.2.3',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/131.0',
      countryHeader: null,
      now: new Date(),
    };
    expect(evaluateNegotiate([rule], ctx)).toEqual({ ruleId: 'r', ruleName: 'office' });
    expect(evaluateNegotiate([rule], { ...ctx, sourceIp: '203.0.113.9' })).toBeNull();
    expect(evaluateNegotiate([rule], { ...ctx, sourceIp: null })).toBeNull();
    expect(evaluateNegotiate([rule], { ...ctx, userAgent: null })).toBeNull();
    expect(evaluateNegotiate([rule], { ...ctx, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)' })).toBeNull();
    expect(evaluateNegotiate([{ ...rule, enabled: false }], ctx)).toBeNull();
    expect(evaluateNegotiate([{ ...rule, countries: ['NL'] }], ctx)).toBeNull();
    expect(evaluateNegotiate([], ctx)).toBeNull();
  });
});
