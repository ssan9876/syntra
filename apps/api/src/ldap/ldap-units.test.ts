import { describe, expect, it } from 'vitest';
import type { LdapApplicationRoute, LdapDirectorySnapshot } from '@syntra/core';
import { LdapAppRouter } from './app-router.js';
import { LdapConfigProblem, parseLdapListenerConfig } from './config.js';
import { buildDirectoryEntries } from './directory-entries.js';

const route = (tenantId: string, applicationId: string, baseDn: string): LdapApplicationRoute => ({
  tenantId,
  applicationId,
  baseDn,
  baseDnNormalized: baseDn.toLowerCase(),
});

describe('LdapAppRouter', () => {
  const routes = [
    route('t-acme', 'app-acme', 'dc=acme,dc=syntra'),
    route('t-acme', 'app-crm', 'dc=crm,dc=acme,dc=syntra'),
    route('t-globex', 'app-globex', 'dc=globex,dc=syntra'),
  ];
  const router = () => new LdapAppRouter(async () => routes);

  it('chooses the application whose base DN is the longest suffix', async () => {
    const r = router();
    expect((await r.bindTarget('uid=jane,ou=people,dc=acme,dc=syntra'))?.route.applicationId).toBe('app-acme');
    expect((await r.bindTarget('uid=jane,ou=people,dc=crm,dc=acme,dc=syntra'))?.route.applicationId).toBe('app-crm');
    expect((await r.bindTarget('UID=Jane, OU=People, DC=Globex, DC=Syntra'))).toMatchObject({
      route: { tenantId: 't-globex' },
      login: 'Jane',
      accountKind: 'person',
    });
  });

  it('reads ou=services as a service account', async () => {
    expect(await router().bindTarget('uid=svc-jenkins,ou=services,dc=acme,dc=syntra')).toMatchObject({
      login: 'svc-jenkins',
      accountKind: 'service',
    });
  });

  it('names no target for anything but uid=<login>,ou=people|services,<base>', async () => {
    const r = router();
    for (const dn of [
      'dc=acme,dc=syntra',
      'ou=people,dc=acme,dc=syntra',
      'cn=jane,ou=people,dc=acme,dc=syntra',
      'uid=jane,ou=groups,dc=acme,dc=syntra',
      'uid=jane,ou=x,ou=people,dc=acme,dc=syntra',
      'uid=jane+cn=j,ou=people,dc=acme,dc=syntra',
      'uid=jane,ou=people,dc=other,dc=syntra',
      'uid=jane\\,ou=people,dc=acme,dc=syntra',
      'not a dn',
      'jane',
    ]) {
      expect(await r.bindTarget(dn), dn).toBeNull();
    }
  });

  it('reloads on a miss, at most once per interval', async () => {
    let calls = 0;
    let now = 0;
    const live: LdapApplicationRoute[] = [];
    const r = new LdapAppRouter(async () => {
      calls += 1;
      return live;
    }, 30_000, 5_000, () => now);
    now = 100_000;
    expect(await r.routeFor('dc=new,dc=syntra')).toBeNull();
    live.push(route('t', 'a', 'dc=new,dc=syntra'));
    now += 1_000;
    expect(await r.routeFor('dc=new,dc=syntra')).toBeNull();
    now += 5_000;
    expect((await r.routeFor('dc=new,dc=syntra'))?.applicationId).toBe('a');
    expect(calls).toBe(3);
  });
});

describe('buildDirectoryEntries', () => {
  const snapshot: LdapDirectorySnapshot = {
    applicationId: 'app',
    baseDn: 'dc=acme,dc=syntra',
    attributeMapping: { cn: 'displayName', sn: 'familyName', givenName: 'givenName', mail: 'email', displayName: 'displayName', employeeNumber: 'externalId' },
    people: [
      {
        userId: 'u1',
        login: 'jane',
        email: 'jane@acme.test',
        displayName: 'Jane Doe',
        givenName: 'Jane',
        familyName: 'Doe',
        externalId: 'E-1',
        groupIds: ['g1'],
      },
      {
        userId: 'u2',
        login: 'o,brien',
        email: '',
        displayName: '',
        givenName: '',
        familyName: '',
        externalId: null,
        groupIds: [],
      },
    ],
    groups: [
      { id: 'g1', name: 'Admins', memberUserIds: ['u1', 'not-visible'] },
      { id: 'g2', name: 'Empty', memberUserIds: ['not-visible'] },
    ],
  };
  const entries = buildDirectoryEntries(snapshot);
  const byDn = new Map(entries.map((e) => [e.dn, e]));

  it('roots people and groups under the base DN', () => {
    expect(entries.slice(0, 3).map((e) => e.dn)).toEqual(['dc=acme,dc=syntra', 'ou=people,dc=acme,dc=syntra', 'ou=groups,dc=acme,dc=syntra']);
    expect(byDn.get('dc=acme,dc=syntra')!.attributes).toEqual({ objectClass: ['top', 'domain'], dc: ['acme'] });
  });

  it('writes people as inetOrgPerson with mapped attributes, memberOf and entryUUID', () => {
    expect(byDn.get('uid=jane,ou=people,dc=acme,dc=syntra')).toEqual({
      dn: 'uid=jane,ou=people,dc=acme,dc=syntra',
      attributes: {
        objectClass: ['top', 'person', 'organizationalPerson', 'inetOrgPerson'],
        uid: ['jane'],
        cn: ['Jane Doe'],
        sn: ['Doe'],
        givenName: ['Jane'],
        mail: ['jane@acme.test'],
        displayName: ['Jane Doe'],
        employeeNumber: ['E-1'],
        memberOf: ['cn=Admins,ou=groups,dc=acme,dc=syntra'],
      },
      operational: { entryUUID: ['u1'] },
    });
  });

  it('escapes DN values and keeps cn and sn present', () => {
    const odd = byDn.get('uid=o\\,brien,ou=people,dc=acme,dc=syntra');
    expect(odd?.attributes.cn).toEqual(['o,brien']);
    expect(odd?.attributes.sn).toEqual(['o,brien']);
    expect(odd?.attributes.mail).toBeUndefined();
  });

  it('writes groups as groupOfNames with visible members only, and drops empty ones', () => {
    expect(byDn.get('cn=Admins,ou=groups,dc=acme,dc=syntra')).toEqual({
      dn: 'cn=Admins,ou=groups,dc=acme,dc=syntra',
      attributes: { objectClass: ['top', 'groupOfNames'], cn: ['Admins'], member: ['uid=jane,ou=people,dc=acme,dc=syntra'] },
      operational: { entryUUID: ['g1'] },
    });
    expect(byDn.has('cn=Empty,ou=groups,dc=acme,dc=syntra')).toBe(false);
  });
});

describe('parseLdapListenerConfig', () => {
  const files: Record<string, string> = { '/c.pem': 'CERT', '/k.pem': 'KEY' };
  const read = (path: string) => {
    const content = files[path];
    if (content === undefined) throw new Error('ENOENT');
    return content;
  };

  it('defaults to 389 and 636 with TLS material', () => {
    expect(parseLdapListenerConfig({ TLS_CERT_FILE: '/c.pem', TLS_KEY_FILE: '/k.pem' }, read)).toEqual({
      host: '0.0.0.0',
      plainPort: 389,
      tlsPort: 636,
      tls: { cert: 'CERT', key: 'KEY' },
      allowPlaintextBind: false,
      bindLimits: { perAddress: 600, perTenant: 6000 },
    });
  });

  it('reads the bind limits, the tenant limit ten times the address limit unless set', () => {
    expect(parseLdapListenerConfig({ LDAP_BIND_RATE_LIMIT_MAX: '50' }, read).bindLimits).toEqual({ perAddress: 50, perTenant: 500 });
    expect(
      parseLdapListenerConfig({ LDAP_BIND_RATE_LIMIT_MAX: '50', LDAP_BIND_RATE_LIMIT_TENANT_MAX: '80' }, read).bindLimits,
    ).toEqual({ perAddress: 50, perTenant: 80 });
  });

  it('does not take the portal sign-in limit', () => {
    expect(parseLdapListenerConfig({ AUTH_RATE_LIMIT_MAX: '10' }, read).bindLimits.perAddress).toBe(600);
  });

  it('turns LDAPS off without TLS material', () => {
    expect(parseLdapListenerConfig({}, read)).toMatchObject({ plainPort: 389, tlsPort: null, tls: null });
  });

  it('accepts off and custom ports', () => {
    expect(parseLdapListenerConfig({ TLS_CERT_FILE: '/c.pem', TLS_KEY_FILE: '/k.pem', LDAP_PORT: 'off', LDAPS_PORT: '1636' }, read)).toMatchObject({
      plainPort: null,
      tlsPort: 1636,
    });
  });

  it('names the variable that is wrong', () => {
    const problem = (env: Record<string, string>) => {
      try {
        parseLdapListenerConfig(env, read);
      } catch (err) {
        if (err instanceof LdapConfigProblem) return err.variable;
      }
      return null;
    };
    expect(problem({ TLS_CERT_FILE: '/c.pem' })).toBe('TLS_KEY_FILE');
    expect(problem({ TLS_CERT_FILE: '/missing', TLS_KEY_FILE: '/k.pem' })).toBe('TLS_CERT_FILE');
    expect(problem({ LDAP_PORT: '99999' })).toBe('LDAP_PORT');
    expect(problem({ LDAP_PORT: 'off' })).toBe('LDAP_PORT');
    expect(problem({ LDAP_BIND_RATE_LIMIT_MAX: '0' })).toBe('LDAP_BIND_RATE_LIMIT_MAX');
    expect(problem({ LDAP_BIND_RATE_LIMIT_TENANT_MAX: 'many' })).toBe('LDAP_BIND_RATE_LIMIT_TENANT_MAX');
  });
});
