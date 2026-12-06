import { beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import { createUser } from './user-service.js';
import { createPerson, linkUserToPerson } from '../identity/person-service.js';
import { hashPassword, setPasswordHash } from '../auth/password.js';
import { completePasswordReset } from '../auth/password-reset.js';
import { notificationsSettled } from '../notify/delivery.js';
import { memoryTransport } from '../notify/notification-service.js';
import { localMasterKeyProvider } from '../vault/master-key.js';
import { sendWelcomeEmail, WELCOME_SETUP_LIFETIME_MS, welcomeSkipMessage } from './welcome.js';

const PUBLIC_URL = 'https://idm.example.test';
const NOW = new Date('2026-12-08T09:00:00Z');
const provider = localMasterKeyProvider(Buffer.alloc(32, 7));
const RP = { id: 'syntra.example.test', origin: 'https://syntra.example.test' };

let tenantId: string;
let transport: ReturnType<typeof memoryTransport>;

beforeEach(async () => {
  await resetDatabase();
  transport = memoryTransport();
  const tenant = await prisma.tenant.create({
    data: { name: 'Acme', slug: 'acme', primaryDomain: 'syntra.example.test', welcomeEmailEnabled: true },
  });
  tenantId = tenant.id;
});

/** A person with the given personal email, and a login linked to them. */
async function joiner(personalEmail: string | null = 'jo.private@mail.test') {
  return withTenant(tenantId, async (tx) => {
    const person = await createPerson(tx, {
      givenName: 'Jo',
      familyName: 'Doe',
      businessEmail: 'jo.doe@acme.test',
      ...(personalEmail ? { personalEmail } : {}),
    });
    const user = await createUser(tx, {
      login: 'jdoe',
      email: 'jo.doe@acme.test',
      displayName: 'Jo Doe',
      personId: person.id,
    });
    await linkUserToPerson(tx, user.id, person.id);
    return user;
  });
}

const send = (userId: string, trigger: 'created' | 'manual' = 'created') =>
  sendWelcomeEmail(tenantId, transport, PUBLIC_URL, {
    userId,
    actorUserId: null,
    sourceIp: null,
    trigger,
    now: NOW,
    wait: true,
  });

const tokenFrom = (text: string) => /reset-password\?token=([A-Za-z0-9_-]+)/.exec(text)?.[1];

describe('sendWelcomeEmail', () => {
  it('mails the personal address a working setup link on the tenant\'s own host', async () => {
    const user = await joiner();
    const outcome = await send(user.id);

    expect(outcome).toEqual({
      sent: true,
      expiresAt: new Date(NOW.getTime() + WELCOME_SETUP_LIFETIME_MS),
      delivered: true,
    });
    expect(transport.sent).toHaveLength(1);
    const message = transport.sent[0]!;
    expect(message.to).toBe('jo.private@mail.test');
    expect(message.subject).toBe('Welcome to Acme: set up your sign-in');
    expect(message.text).toContain('Username: jdoe');
    expect(message.text).toContain('https://syntra.example.test/reset-password?token=');
    expect(message.text).toContain('https://syntra.example.test/login');
    expect(message.text).toContain('2026-12-11 09:00 UTC');

    // The link sets the account's first password.
    const result = await completePasswordReset(tenantId, transport, provider, {
      token: tokenFrom(message.text)!,
      newPassword: 'a long enough first passphrase',
      relyingParty: RP,
      sourceIp: null,
      now: new Date(NOW.getTime() + 60_000),
    });
    expect(result.ok).toBe(true);
    await notificationsSettled();
  });

  it('audits the send without the address or the link', async () => {
    const user = await joiner();
    await send(user.id);

    const event = await withTenant(tenantId, (tx) =>
      tx.auditEvent.findFirst({ where: { action: 'user.welcome_sent' } }),
    );
    expect(event?.targetId).toBe(user.id);
    const payload = JSON.stringify(event?.payload ?? {});
    expect(payload).not.toContain('jo.private@mail.test');
    expect(payload).not.toContain(tokenFrom(transport.sent[0]!.text)!);
  });

  it('sends nothing on create while the tenant setting is off, and records nothing', async () => {
    await prisma.tenant.update({ where: { id: tenantId }, data: { welcomeEmailEnabled: false } });
    const user = await joiner();

    expect(await send(user.id)).toEqual({ sent: false, reason: 'disabled' });
    expect(transport.sent).toHaveLength(0);
    const events = await withTenant(tenantId, (tx) =>
      tx.auditEvent.count({ where: { action: { startsWith: 'user.welcome' } } }),
    );
    expect(events).toBe(0);
  });

  it('sends on a manual request even with the setting off', async () => {
    await prisma.tenant.update({ where: { id: tenantId }, data: { welcomeEmailEnabled: false } });
    const user = await joiner();

    expect((await send(user.id, 'manual')).sent).toBe(true);
    expect(transport.sent).toHaveLength(1);
  });

  it('skips a person with no personal email, and records why', async () => {
    const user = await joiner(null);

    expect(await send(user.id)).toEqual({ sent: false, reason: 'no_personal_email' });
    expect(transport.sent).toHaveLength(0);
    const event = await withTenant(tenantId, (tx) =>
      tx.auditEvent.findFirst({ where: { action: 'user.welcome_skipped' } }),
    );
    expect(event?.payload).toMatchObject({ login: 'jdoe', reason: 'no_personal_email' });
  });

  it('skips an account that already has a password', async () => {
    const user = await joiner();
    const hash = await hashPassword('an existing passphrase here');
    await withTenant(tenantId, (tx) => setPasswordHash(tx, user.id, hash));

    expect(await send(user.id)).toEqual({ sent: false, reason: 'has_password' });
    expect(await withTenant(tenantId, (tx) => tx.passwordResetToken.count())).toBe(0);
  });

  it('skips an account linked to no person', async () => {
    const user = await withTenant(tenantId, (tx) =>
      createUser(tx, { login: 'svc', email: 'svc@acme.test', displayName: 'Svc' }),
    );
    expect(await send(user.id)).toEqual({ sent: false, reason: 'no_person' });
  });

  it('skips a service account, an inactive one and a federated one', async () => {
    const user = await joiner();
    await withTenant(tenantId, (tx) => tx.user.update({ where: { id: user.id }, data: { kind: 'service' } }));
    expect(await send(user.id)).toEqual({ sent: false, reason: 'service_account' });

    await withTenant(tenantId, (tx) =>
      tx.user.update({ where: { id: user.id }, data: { kind: 'person', status: 'inactive' } }),
    );
    expect(await send(user.id)).toEqual({ sent: false, reason: 'inactive' });

    await withTenant(tenantId, (tx) =>
      tx.user.update({ where: { id: user.id }, data: { status: 'active', passwordSource: 'upstream' } }),
    );
    expect(await send(user.id)).toEqual({ sent: false, reason: 'not_local' });
    expect(transport.sent).toHaveLength(0);
  });

  it('replaces the previous link when sent again', async () => {
    const user = await joiner();
    await send(user.id, 'manual');
    await send(user.id, 'manual');

    const live = await withTenant(tenantId, (tx) =>
      tx.passwordResetToken.count({ where: { userId: user.id, consumedAt: null } }),
    );
    expect(live).toBe(1);
  });
});

describe('welcomeSkipMessage', () => {
  it('names the account and the fix', () => {
    expect(welcomeSkipMessage('no_personal_email', 'jdoe')).toBe(
      'The person linked to jdoe has no personal email. Add one on the person.',
    );
  });
});
