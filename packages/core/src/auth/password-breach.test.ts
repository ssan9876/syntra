import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import { createUser } from '../directory/user-service.js';
import { memoryTransport } from '../notify/notification-service.js';
import { notificationsSettled } from '../notify/delivery.js';
import { localMasterKeyProvider } from '../vault/master-key.js';
import { authorize } from './authorize.js';
import { setBreachedPasswordsFetch, setBreachedPasswordsFile } from './breached-passwords.js';
import { changeOwnPassword, setPasswordAsAdmin } from './password-change.js';
import { signInBreachChecksSettled } from './password-policy.js';
import { renewExpiredPassword } from './password-renewal.js';
import { completePasswordReset, issuePasswordSetup, requestPasswordReset } from './password-reset.js';
import { hashPassword, setPasswordHash, verifyPassword } from './password.js';
import { createSession, resolveSession } from './session-service.js';

/**
 * The breach-list check, through every path that sets a password and through
 * sign-in. The range API is a function supplied here: nothing in this file
 * reaches the network.
 */

const provider = localMasterKeyProvider(Buffer.alloc(32, 21));
const RP = { id: 'acme.syntra.test', origin: 'http://acme.syntra.test' };

const PASSWORD = 'correct horse battery staple';
const LEAKED = 'password123456';
const CLEAN = 'a completely different passphrase';
const PASSWORD_HASH = await hashPassword(PASSWORD);

const sha1 = (text: string) => createHash('sha1').update(text, 'utf8').digest('hex').toUpperCase();

let tenantId: string;
let userId: string;
let adminId: string;
let rangeCalls: number;

/** A range API that lists exactly these passwords. */
function listing(...passwords: string[]) {
  const hashes = passwords.map(sha1);
  setBreachedPasswordsFetch(async (url) => {
    rangeCalls += 1;
    const prefix = url.slice(-5);
    const rows = hashes.filter((h) => h.startsWith(prefix)).map((h) => `${h.slice(5)}:12`);
    return { ok: true, status: 200, text: async () => [...rows, `${'0'.repeat(35)}:0`].join('\r\n') };
  });
}

function rangeDown() {
  setBreachedPasswordsFetch(async () => {
    rangeCalls += 1;
    throw new Error('getaddrinfo ENOTFOUND api.pwnedpasswords.com');
  });
}

const policy = (data: {
  breachedPasswordCheck?: string;
  breachedPasswordUnavailable?: string;
  breachedPasswordSignInCheck?: boolean;
}) => prisma.tenant.update({ where: { id: tenantId }, data });

beforeEach(async () => {
  await resetDatabase();
  rangeCalls = 0;
  const t = await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } });
  tenantId = t.id;
  await withTenant(tenantId, async (tx) => {
    const user = await createUser(tx, { login: 'jdoe', email: 'jo.doe@acme.test', displayName: 'J Doe' });
    userId = user.id;
    await setPasswordHash(tx, user.id, PASSWORD_HASH);
    const admin = await createUser(tx, { login: 'admin', email: 'admin@acme.test', displayName: 'Admin' });
    adminId = admin.id;
  });
});

afterEach(async () => {
  await signInBreachChecksSettled();
  setBreachedPasswordsFetch(null);
  setBreachedPasswordsFile(null);
});

async function sessionId(): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const created = await createSession(
      tx,
      { status: 'allow', userId, scope: 'portal', satisfiedFactor: null, mayElevate: false, applicationId: null },
      { ip: null, userAgent: null },
    );
    return (await resolveSession(tx, created.token))!.sessionId;
  });
}

const change = async (newPassword: string) =>
  changeOwnPassword(tenantId, provider, {
    userId,
    currentPassword: PASSWORD,
    newPassword,
    sessionId: await sessionId(),
    sourceIp: '10.1.2.3',
  });

const signIn = (password = PASSWORD) =>
  authorize(tenantId, {
    kind: 'primary',
    principal: { kind: 'password', login: 'jdoe', password },
    applicationId: null,
    sourceIp: '10.1.2.3',
    relyingParty: RP,
    scope: 'portal',
  });

const credential = () =>
  withTenant(tenantId, (tx) => tx.passwordCredential.findUniqueOrThrow({ where: { userId } }));

const events = (action: string) =>
  withTenant(tenantId, (tx) => tx.auditEvent.findMany({ where: { action } }));

/** Nothing derived from the password may be in what was recorded. */
function expectNoTrace(recorded: unknown, password: string) {
  const text = JSON.stringify(recorded).toUpperCase();
  const hash = sha1(password);
  expect(text).not.toContain(password.toUpperCase());
  expect(text).not.toContain(hash);
  expect(text).not.toContain(hash.slice(5));
  expect(text).not.toContain(hash.slice(0, 5));
}

describe('with the check off (the default)', () => {
  it('asks nothing and accepts a listed password', async () => {
    listing(LEAKED);
    expect((await change(LEAKED)).ok).toBe(true);
    expect(rangeCalls).toBe(0);
  });
});

describe('a new password in the breach list', () => {
  beforeEach(async () => {
    await policy({ breachedPasswordCheck: 'online' });
    listing(LEAKED);
  });

  it('is refused on a self-service change, and the refusal is audited without the password', async () => {
    const outcome = await change(LEAKED);

    expect(outcome).toEqual({ ok: false, reason: 'weak_password', detail: 'breached' });
    expect(await verifyPassword((await credential()).hash, PASSWORD)).toBe(true);

    const refused = await events('auth.password_refused_breached');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      actorUserId: userId,
      targetId: userId,
      outcome: 'failure',
      payload: { via: 'change', mode: 'online' },
    });
    expectNoTrace(await withTenant(tenantId, (tx) => tx.auditEvent.findMany()), LEAKED);
  });

  it('is refused when an administrator sets it, naming the administrator', async () => {
    const outcome = await setPasswordAsAdmin(tenantId, provider, {
      userId,
      actorUserId: adminId,
      newPassword: LEAKED,
      sourceIp: '10.1.2.3',
    });

    expect(outcome).toEqual({ ok: false, reason: 'weak_password', detail: 'breached' });
    const refused = await events('auth.password_refused_breached');
    expect(refused[0]).toMatchObject({ actorUserId: adminId, targetId: userId, payload: { via: 'admin_set' } });
  });

  it('is refused on renewal at sign-in', async () => {
    await withTenant(tenantId, (tx) =>
      tx.passwordCredential.update({ where: { userId }, data: { mustChange: true } }),
    );
    const started = await signIn();
    expect(started.status).toBe('renew');
    const attemptToken = (started as { attemptToken: string }).attemptToken;

    expect(
      await renewExpiredPassword(tenantId, provider, { attemptToken, newPassword: LEAKED, sourceIp: null }),
    ).toEqual({ ok: false, reason: 'weak_password', detail: 'breached' });
    expect(
      (await renewExpiredPassword(tenantId, provider, { attemptToken, newPassword: CLEAN, sourceIp: null })).ok,
    ).toBe(true);
  });

  it('is refused on a reset, and the link still works for another password', async () => {
    const transport = memoryTransport();
    await requestPasswordReset(tenantId, transport, 'http://acme.syntra.test', {
      login: 'jdoe',
      sourceIp: '10.1.2.3',
      floorMs: 1,
    });
    await notificationsSettled();
    const token = /token=([A-Za-z0-9_-]+)/.exec(transport.sent[0]?.text ?? '')![1]!;
    const complete = (newPassword: string) =>
      completePasswordReset(tenantId, transport, provider, {
        token,
        newPassword,
        relyingParty: RP,
        sourceIp: '10.1.2.3',
      });

    expect(await complete(LEAKED)).toEqual({ ok: false, reason: 'weak_password', detail: 'breached' });
    expect((await complete(CLEAN)).ok).toBe(true);
    expect((await events('auth.password_refused_breached'))[0]).toMatchObject({ payload: { via: 'reset' } });
  });

  it('is refused on a setup link, the one the welcome email sends', async () => {
    const transport = memoryTransport();
    const joinerId = await withTenant(tenantId, async (tx) => {
      const joiner = await createUser(tx, { login: 'newbie', email: 'new.bie@acme.test', displayName: 'New Bie' });
      return joiner.id;
    });
    // Minted unprompted, as for an account created by onboarding.
    const issued = await withTenant(tenantId, (tx) =>
      issuePasswordSetup(tx, { userId: joinerId, actorUserId: null, sourceIp: null }),
    );
    if (!issued.ok) throw new Error(`setup link not issued: ${issued.reason}`);
    const complete = (newPassword: string) =>
      completePasswordReset(tenantId, transport, provider, {
        token: issued.token,
        newPassword,
        relyingParty: RP,
        sourceIp: '10.1.2.3',
      });

    expect(await complete(LEAKED)).toEqual({ ok: false, reason: 'weak_password', detail: 'breached' });
    const refused = await events('auth.password_refused_breached');
    expect(refused[0]).toMatchObject({ targetId: joinerId, payload: { via: 'reset' } });
    expectNoTrace(refused, LEAKED);
    expect((await complete(CLEAN)).ok).toBe(true);
  });

  it('accepts a password that is not listed', async () => {
    expect((await change(CLEAN)).ok).toBe(true);
    expect(rangeCalls).toBe(1);
    expect(await events('auth.password_refused_breached')).toHaveLength(0);
  });

  it('does not ask about a password the local policy already refuses', async () => {
    expect(await change('short')).toEqual({ ok: false, reason: 'weak_password', detail: 'too_short' });
    expect(rangeCalls).toBe(0);
  });
});

describe('when the list cannot be read', () => {
  it('accepts the password and records it, by default', async () => {
    await policy({ breachedPasswordCheck: 'online' });
    rangeDown();

    expect((await change(CLEAN)).ok).toBe(true);

    const recorded = await events('auth.password_breach_check_unavailable');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      targetId: userId,
      payload: { via: 'change', mode: 'online', cause: 'network', passwordAccepted: true },
    });
    expectNoTrace(recorded, CLEAN);
  });

  it('refuses the password when the tenant says so', async () => {
    await policy({ breachedPasswordCheck: 'online', breachedPasswordUnavailable: 'refuse' });
    rangeDown();

    expect(await change(CLEAN)).toEqual({
      ok: false,
      reason: 'weak_password',
      detail: 'breach_check_unavailable',
    });
    expect(await verifyPassword((await credential()).hash, PASSWORD)).toBe(true);
    expect((await events('auth.password_breach_check_unavailable'))[0]).toMatchObject({
      payload: { cause: 'network', passwordAccepted: false },
    });
  });

  it('treats an offline list with no file the same way', async () => {
    await policy({ breachedPasswordCheck: 'offline', breachedPasswordUnavailable: 'refuse' });

    expect(await change(CLEAN)).toEqual({
      ok: false,
      reason: 'weak_password',
      detail: 'breach_check_unavailable',
    });
    expect((await events('auth.password_breach_check_unavailable'))[0]).toMatchObject({
      payload: { mode: 'offline', cause: 'file_not_configured' },
    });
  });

  it('never stops a sign-in, even set to refuse with the sign-in check on', async () => {
    await policy({
      breachedPasswordCheck: 'online',
      breachedPasswordUnavailable: 'refuse',
      breachedPasswordSignInCheck: true,
    });
    rangeDown();

    expect((await signIn()).status).toBe('allow');
    await signInBreachChecksSettled();
    expect(rangeCalls).toBe(1);
    expect((await credential()).mustChange).toBe(false);
    expect((await signIn()).status).toBe('allow');
  });
});

describe('the check at sign-in', () => {
  it('is not made unless the second setting is on', async () => {
    await policy({ breachedPasswordCheck: 'online' });
    listing(PASSWORD);

    expect((await signIn()).status).toBe('allow');
    await signInBreachChecksSettled();

    expect(rangeCalls).toBe(0);
    expect((await credential()).mustChange).toBe(false);
  });

  it('requires a change at the next sign-in when the password is listed', async () => {
    await policy({ breachedPasswordCheck: 'online', breachedPasswordSignInCheck: true });
    listing(PASSWORD);

    // This sign-in is not refused: it is allowed, or sent to choose a new
    // password if the check finished first.
    expect(['allow', 'renew']).toContain((await signIn()).status);
    await signInBreachChecksSettled();

    expect((await credential()).mustChange).toBe(true);
    const found = await events('auth.password_breached_at_sign_in');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ targetId: userId, payload: { mode: 'online', mustChange: true } });
    expectNoTrace(await withTenant(tenantId, (tx) => tx.auditEvent.findMany()), PASSWORD);

    expect((await signIn()).status).toBe('renew');
    await signInBreachChecksSettled();
    // Already flagged: not asked again, not recorded again.
    expect(await events('auth.password_breached_at_sign_in')).toHaveLength(1);
  });

  it('leaves a password that is not listed alone', async () => {
    await policy({ breachedPasswordCheck: 'online', breachedPasswordSignInCheck: true });
    listing(LEAKED);

    expect((await signIn()).status).toBe('allow');
    await signInBreachChecksSettled();

    expect(rangeCalls).toBe(1);
    expect((await credential()).mustChange).toBe(false);
  });

  it('is not made for a wrong password', async () => {
    await policy({ breachedPasswordCheck: 'online', breachedPasswordSignInCheck: true });
    listing(LEAKED);

    expect((await signIn(LEAKED)).status).toBe('deny');
    await signInBreachChecksSettled();
    expect(rangeCalls).toBe(0);
  });

  it('never flags a service account', async () => {
    await policy({ breachedPasswordCheck: 'online', breachedPasswordSignInCheck: true });
    await withTenant(tenantId, (tx) => tx.user.update({ where: { id: userId }, data: { kind: 'service' } }));
    listing(PASSWORD);

    await signIn();
    await signInBreachChecksSettled();

    expect((await credential()).mustChange).toBe(false);
  });
});
