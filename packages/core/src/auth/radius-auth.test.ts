import { beforeEach, describe, expect, it } from 'vitest';
import * as OTPAuth from 'otpauth';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import { createUser } from '../directory/user-service.js';
import { addMember, createGroup } from '../directory/group-service.js';
import { createApplication } from '../access/application-service.js';
import { assignApplication } from '../access/assignment-service.js';
import { createAppPassword, prepareAppPassword } from '../access/ldap/app-password-service.js';
import {
  RADIUS_SECRET_LENGTH,
  RadiusConfigError,
  createRadiusClient,
  deleteRadiusClient,
  generateRadiusSecret,
  listRadiusClientRoutes,
  radiusReplyAttributesFor,
  readRadiusClientSecret,
  rotateRadiusClientSecret,
  upsertRadiusConfig,
} from '../access/radius/radius-config-service.js';
import { addRule } from '../policy/policy-service.js';
import { localMasterKeyProvider } from '../vault/master-key.js';
import { authenticate } from './login-service.js';
import { hashPassword, setPasswordHash } from './password.js';
import { TOTP_PERIOD_SECONDS, beginTotpEnrolment, confirmTotpEnrolment, installTotpVerifier } from './mfa/totp.js';
import { resetFactorVerifiers } from './mfa/registry.js';
import { authorize, type AuthorizeRequest } from './authorize.js';

const provider = localMasterKeyProvider(Buffer.alloc(32, 9));
const FACTS = { clientId: '00000000-0000-4000-8000-000000000001', clientName: 'vpn-gw', nasIdentifier: 'fw-01', nasIpAddress: '192.0.2.1', callingStationId: '198.51.100.7' };

let tenantId: string;
let appId: string;
let janeId: string;
let appPassword: string;

const config = (over: Partial<{ primaryPasswordAllowed: boolean; totpRequired: boolean }> = {}) =>
  withTenant(tenantId, (tx) =>
    upsertRadiusConfig(tx, appId, { primaryPasswordAllowed: false, totpRequired: false, replyAttributes: [], ...over }),
  );

const request = (over: Partial<Extract<AuthorizeRequest, { kind: 'radius' }>> = {}) =>
  authorize(tenantId, { kind: 'radius', login: 'jane', password: appPassword, applicationId: appId, sourceIp: '192.0.2.1', radius: FACTS, ...over });

const lastEvent = (action: string) =>
  withTenant(tenantId, (tx) => tx.auditEvent.findFirstOrThrow({ where: { action }, orderBy: { sequence: 'desc' } }));

beforeEach(async () => {
  await resetDatabase();
  resetFactorVerifiers();
  installTotpVerifier(provider);
  tenantId = (await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme', lockoutThreshold: 3 } })).id;
  await withTenant(tenantId, async (tx) => {
    appId = (await createApplication(tx, { name: 'VPN', slug: 'vpn', type: 'radius' })).id;
    janeId = (await createUser(tx, { login: 'jane', email: 'jane@acme.test', displayName: 'Jane Doe' })).id;
    await assignApplication(tx, appId, { type: 'user', id: janeId });
  });
  await config();
  const hash = await hashPassword('jane-primary');
  await withTenant(tenantId, (tx) => setPasswordHash(tx, janeId, hash));
  const made = await prepareAppPassword();
  await withTenant(tenantId, (tx) =>
    createAppPassword(tx, { userId: janeId, applicationId: appId, name: 'VPN', publicId: made.publicId, hash: made.hash, expiresAt: null, createdBy: null }),
  );
  appPassword = made.password;
});

describe('authorize: RADIUS', () => {
  it('allows an app password made for the RADIUS application, and audits radius.auth without the password', async () => {
    expect(await request()).toMatchObject({ status: 'allow', userId: janeId, appPasswordId: expect.any(String) });
    const event = await lastEvent('radius.auth');
    expect(event).toMatchObject({ outcome: 'success', targetId: appId, sourceIp: '192.0.2.1' });
    expect(event.payload).toMatchObject({ login: 'jane', client: 'vpn-gw', nasIdentifier: 'fw-01', callingStationId: '198.51.100.7', credential: 'app_password' });
    expect(JSON.stringify(event.payload)).not.toContain(appPassword);
  });

  it('refuses the primary password unless the application allows it', async () => {
    expect(await request({ password: 'jane-primary' })).toEqual({ status: 'deny', reason: 'invalid_credentials' });
    await config({ primaryPasswordAllowed: true });
    expect(await request({ password: 'jane-primary' })).toMatchObject({ status: 'allow', appPasswordId: null });
  });

  it('refuses an application that is not RADIUS, or has no RADIUS settings', async () => {
    await withTenant(tenantId, (tx) => tx.radiusConfig.deleteMany());
    expect(await request()).toEqual({ status: 'deny', reason: 'invalid_credentials' });
  });

  it('refuses a person not assigned to the application', async () => {
    await withTenant(tenantId, (tx) => tx.appAssignment.deleteMany());
    expect(await request()).toEqual({ status: 'deny', reason: 'not_assigned' });
  });

  it('throttles a login after five failures, audited once, and an app password still signs in', async () => {
    for (let i = 0; i < 5; i += 1) expect(await request({ password: `wrong-${i}` })).toMatchObject({ status: 'deny' });
    expect(await request({ password: 'wrong-again' })).toEqual({ status: 'deny', reason: 'throttled' });
    expect(await withTenant(tenantId, (tx) => tx.auditEvent.count({ where: { action: 'radius.auth_throttled' } }))).toBe(1);
    expect(await request()).toMatchObject({ status: 'allow' });
  });

  it('refuses a locked-out account, and its failures do not count toward the lockout', async () => {
    await config({ primaryPasswordAllowed: true });
    for (let i = 0; i < 3; i += 1) await request({ password: `wrong-${i}` });
    expect(await withTenant(tenantId, (tx) => tx.loginLockout.count())).toBe(0);
    for (let i = 0; i < 3; i += 1) await authenticate(tenantId, { login: 'jane', password: 'wrong', sourceIp: null });
    expect(await request()).toEqual({ status: 'deny', reason: 'account_locked' });
  });

  it('refuses when the sign-in policy wants a second factor and the application asks for none', async () => {
    await withTenant(tenantId, (tx) => addRule(tx, { name: 'MFA', outcome: 'require_mfa' }));
    expect(await request()).toEqual({ status: 'deny', reason: 'factor_impossible_for_token' });
    expect((await lastEvent('radius.auth_denied')).payload).toMatchObject({ reason: 'factor_impossible_for_token', ruleName: 'MFA' });
  });
});

describe('authorize: RADIUS authenticator code', () => {
  const NOW = new Date();
  const codeAt = (secret: string, at: Date) =>
    OTPAuth.TOTP.generate({ secret: OTPAuth.Secret.fromBase32(secret), period: TOTP_PERIOD_SECONDS, digits: 6, algorithm: 'SHA1', timestamp: at.getTime() });

  async function enrol(): Promise<string> {
    const enrolment = await withTenant(tenantId, (tx) => beginTotpEnrolment(tx, provider, janeId));
    const earlier = new Date(NOW.getTime() - 120_000);
    await confirmTotpEnrolment(tenantId, provider, janeId, codeAt(enrolment.secret, earlier), earlier);
    return enrolment.secret;
  }

  const answer = (attemptToken: string, code: string, over: Partial<Extract<AuthorizeRequest, { kind: 'radius_code' }>> = {}) =>
    authorize(tenantId, {
      kind: 'radius_code',
      attemptToken,
      code,
      login: 'jane',
      applicationId: appId,
      credential: 'app_password',
      appPasswordId: null,
      sourceIp: '192.0.2.1',
      radius: FACTS,
      now: NOW,
      ...over,
    });

  it('challenges for TOTP only, then allows with the right code, once', async () => {
    const secret = await enrol();
    await config({ totpRequired: true });
    await withTenant(tenantId, (tx) => addRule(tx, { name: 'MFA', outcome: 'require_mfa' }));
    const challenge = await request({ now: NOW });
    expect(challenge).toMatchObject({ status: 'challenge', acceptableFactors: ['totp'], radius: { credential: 'app_password' } });
    if (challenge.status !== 'challenge') throw new Error('no challenge');
    const allowed = await answer(challenge.attemptToken, codeAt(secret, NOW));
    expect(allowed).toMatchObject({ status: 'allow', userId: janeId, satisfiedFactor: 'totp' });
    expect((await lastEvent('radius.auth')).payload).toMatchObject({ stage: 'totp', client: 'vpn-gw' });
    // Single use.
    expect(await answer(challenge.attemptToken, codeAt(secret, NOW))).toEqual({ status: 'deny', reason: 'attempt_invalid' });
  });

  it('refuses a wrong code and counts it against the factor lockout', async () => {
    await enrol();
    await config({ totpRequired: true });
    const challenge = await request({ now: NOW });
    if (challenge.status !== 'challenge') throw new Error('no challenge');
    expect(await answer(challenge.attemptToken, '000000')).toEqual({ status: 'deny', reason: 'factor_invalid' });
    expect(await withTenant(tenantId, (tx) => tx.auditEvent.count({ where: { action: 'auth.mfa_failed' } }))).toBe(1);
    expect((await lastEvent('radius.auth')).payload).toMatchObject({ stage: 'totp', reason: 'factor_invalid' });
  });

  it('refuses an attempt opened for another application', async () => {
    const secret = await enrol();
    await config({ totpRequired: true });
    const challenge = await request({ now: NOW });
    if (challenge.status !== 'challenge') throw new Error('no challenge');
    const other = await withTenant(tenantId, (tx) => createApplication(tx, { name: 'Other', slug: 'other', type: 'radius' }));
    expect(await answer(challenge.attemptToken, codeAt(secret, NOW), { applicationId: other.id })).toEqual({
      status: 'deny',
      reason: 'attempt_invalid',
    });
  });

  it('refuses a login with no authenticator app enrolled', async () => {
    await config({ totpRequired: true });
    expect(await request()).toEqual({ status: 'deny', reason: 'factor_not_enrolled' });
  });
});

describe('RADIUS clients and reply attributes', () => {
  it('makes secrets of letters and digits without look-alikes, all different', () => {
    const made = Array.from({ length: 50 }, () => generateRadiusSecret());
    for (const secret of made) expect(secret).toMatch(/^[A-HJ-NP-Za-km-np-z2-9]{40}$/);
    expect(new Set(made).size).toBe(50);
    expect(new Set(made.join('')).size).toBe(55);
  });

  it('makes a client with a 40-character secret, sealed, readable by the listener, rotated and deleted', async () => {
    const made = await withTenant(tenantId, (tx) =>
      createRadiusClient(tx, provider, { applicationId: appId, name: 'vpn-gw', address: '192.0.2.1/32', createdBy: null }),
    );
    expect(made.secret).toHaveLength(RADIUS_SECRET_LENGTH);
    const routes = await listRadiusClientRoutes();
    expect(routes).toEqual([expect.objectContaining({ tenantId, applicationId: appId, clientId: made.client.id, address: '192.0.2.1/32' })]);
    expect(await readRadiusClientSecret(tenantId, provider, routes[0]!.secretName)).toBe(made.secret);
    const secretRow = await withTenant(tenantId, (tx) => tx.secret.findFirstOrThrow({ where: { name: routes[0]!.secretName } }));
    expect(Buffer.from(secretRow.ciphertext).toString('utf8')).not.toContain(made.secret);

    const rotated = await withTenant(tenantId, (tx) => rotateRadiusClientSecret(tx, provider, { applicationId: appId, clientId: made.client.id }));
    expect(rotated?.secret).not.toBe(made.secret);
    expect(await readRadiusClientSecret(tenantId, provider, routes[0]!.secretName)).toBe(rotated?.secret);

    await expect(
      withTenant(tenantId, (tx) => createRadiusClient(tx, provider, { applicationId: appId, name: 'vpn-gw', address: '192.0.2.2/32', createdBy: null })),
    ).rejects.toBeInstanceOf(RadiusConfigError);

    await withTenant(tenantId, (tx) => deleteRadiusClient(tx, { applicationId: appId, clientId: made.client.id }));
    expect(await listRadiusClientRoutes()).toEqual([]);
    expect(await withTenant(tenantId, (tx) => tx.secret.count({ where: { name: routes[0]!.secretName } }))).toBe(0);
  });

  it('sends fixed attributes to everyone and group attributes to members only', async () => {
    const group = await withTenant(tenantId, (tx) => createGroup(tx, 'Network admins'));
    await withTenant(tenantId, (tx) =>
      upsertRadiusConfig(tx, appId, {
        primaryPasswordAllowed: false,
        totpRequired: false,
        replyAttributes: [
          { attribute: 'Session-Timeout', value: '3600', groupId: null },
          { attribute: 'Class', value: 'netadmin', groupId: group.id },
        ],
      }),
    );
    expect(await withTenant(tenantId, (tx) => radiusReplyAttributesFor(tx, appId, janeId))).toEqual([{ attribute: 'Session-Timeout', value: '3600' }]);
    await withTenant(tenantId, (tx) => addMember(tx, group.id, janeId));
    expect(await withTenant(tenantId, (tx) => radiusReplyAttributesFor(tx, appId, janeId))).toEqual([
      { attribute: 'Session-Timeout', value: '3600' },
      { attribute: 'Class', value: 'netadmin' },
    ]);
  });

  it.each([
    [{ attribute: 'Session-Timeout', value: 'an hour', groupId: null }, 'must be a number of seconds'],
    [{ attribute: 'Session-Timeout', value: '60', groupId: '00000000-0000-4000-8000-000000000009' }, 'cannot depend on a group'],
    [{ attribute: 'Class', value: 'x', groupId: '00000000-0000-4000-8000-000000000009' }, 'not found'],
    [{ attribute: 'Vendor-Specific', value: 'x', groupId: null }, 'not an attribute Syntra sends'],
    [{ attribute: 'Filter-Id', value: 'x'.repeat(254), groupId: null }, '1 to 253 bytes'],
  ])('refuses %o', async (entry, message) => {
    await expect(
      withTenant(tenantId, (tx) =>
        upsertRadiusConfig(tx, appId, { primaryPasswordAllowed: false, totpRequired: false, replyAttributes: [entry as never] }),
      ),
    ).rejects.toThrow(message);
  });
});
