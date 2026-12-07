import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import { localMasterKeyProvider } from '../../vault/master-key.js';
import { createUser } from '../../directory/user-service.js';
import { createApplication } from '../application-service.js';
import { assignApplication } from '../assignment-service.js';
import { ed25519Blob, parseCertificate, parseKrl, publicKeyLine } from './openssh.js';
import { ensureSshCa, listSshCaKeys, rotateSshCa } from './ssh-ca-service.js';
import {
  DEFAULT_SSH_CONFIG,
  SshConfigError,
  principalsFor,
  rotateSshServerToken,
  upsertSshConfig,
  validateSshConfig,
  verifySshServerToken,
} from './ssh-config-service.js';
import {
  issueSshCertificate,
  listUnexpiredSshCertificates,
  revokeLapsedSshCertificates,
  revokeSshCertificate,
  sshRevokedKeys,
} from './ssh-certificate-service.js';

const provider = localMasterKeyProvider(Buffer.alloc(32, 9));
let tenantId: string;
let appId: string;
let userId: string;

const keyLine = () => publicKeyLine(ed25519Blob(generateKeyPairSync('ed25519').publicKey), 'jane@laptop');
const blobOf = (line: string) => Buffer.from(line.split(' ')[1]!, 'base64');

describe('ssh settings', () => {
  it('validates principals, lifetime and addresses', () => {
    const bad = (over: Partial<typeof DEFAULT_SSH_CONFIG>) => {
      try {
        validateSshConfig({ ...DEFAULT_SSH_CONFIG, ...over });
        return null;
      } catch (err) {
        return err instanceof SshConfigError ? err.field : 'other';
      }
    };
    expect(bad({})).toBeNull();
    expect(bad({ principalTemplates: [], fixedPrincipals: [] })).toBe('principalTemplates');
    expect(bad({ principalTemplates: ['{password}'] })).toBe('principalTemplates');
    expect(bad({ principalTemplates: ['{login} root'] })).toBe('principalTemplates');
    expect(bad({ principalTemplates: ['{application}'] })).toBe('principalTemplates');
    expect(bad({ fixedPrincipals: ['-oProxyCommand'] })).toBe('fixedPrincipals');
    expect(bad({ maxLifetimeMinutes: 1441 })).toBe('maxLifetimeMinutes');
    expect(bad({ maxLifetimeMinutes: 4 })).toBe('maxLifetimeMinutes');
    expect(bad({ sourceAddresses: ['10.0.0.0/33'] })).toBe('sourceAddresses');
    expect(validateSshConfig({ ...DEFAULT_SSH_CONFIG, sourceAddresses: [' 10.1.0.0/16 ', '2001:db8::1'] }).sourceAddresses).toEqual([
      '10.1.0.0/16',
      '2001:db8::1',
    ]);
  });

  it('fills principals from the person and leaves out empty ones', () => {
    const person = { login: 'jane', email: 'jane.doe@acme.test', externalId: null, application: 'web-prod' };
    expect(
      principalsFor({ principalTemplates: ['{login}@{application}', '{emailLocalPart}', 'e-{externalId}'], fixedPrincipals: ['deploy@web-prod'] }, person),
    ).toEqual(['jane@web-prod', 'jane.doe', 'deploy@web-prod']);
  });
});

describe('ssh certificates', () => {
  beforeEach(async () => {
    await resetDatabase();
    tenantId = (await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } })).id;
    await withTenant(tenantId, async (tx) => {
      appId = (await createApplication(tx, { name: 'Web servers', slug: 'web-prod', type: 'ssh' })).id;
      await upsertSshConfig(tx, appId, { ...DEFAULT_SSH_CONFIG, fixedPrincipals: ['deploy@web-prod'] });
      userId = (await createUser(tx, { login: 'jane', email: 'jane@acme.test', displayName: 'Jane Doe' })).id;
    });
  });

  const issue = (over: Partial<Parameters<typeof issueSshCertificate>[2]> = {}) =>
    issueSshCertificate(tenantId, provider, { userId, applicationId: appId, publicKey: keyLine(), sourceIp: '10.0.0.5', ...over });

  it('refuses a person the application is not assigned to, and audits it', async () => {
    await expect(issue()).rejects.toMatchObject({ code: 'not_assigned' });
    const event = await withTenant(tenantId, (tx) => tx.auditEvent.findFirstOrThrow({ where: { action: 'ssh.certificate_issued' } }));
    expect(event.outcome).toBe('failure');
    expect(event.payload).toMatchObject({ reason: 'not_assigned' });
  });

  it('refuses a private key', async () => {
    await withTenant(tenantId, (tx) => assignApplication(tx, appId, { type: 'user', id: userId }));
    const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    await expect(issue({ publicKey: pem })).rejects.toMatchObject({ code: 'invalid_key', keyCode: 'private_key' });
  });

  it('signs a certificate under the tenant CA, records it and audits it', async () => {
    await withTenant(tenantId, (tx) => assignApplication(tx, appId, { type: 'user', id: userId }));
    const now = new Date();
    const issued = await issue({ now });
    const cert = parseCertificate(blobOf(issued.certificate));
    expect(cert.signatureValid).toBe(true);
    expect(cert.principals).toEqual(['jane@web-prod', 'deploy@web-prod']);
    expect(cert.keyId).toBe(`jane:${issued.id}`);
    expect(cert.extensions).toEqual(['permit-pty']);
    expect(Number(cert.validBefore) * 1000).toBeLessThanOrEqual(now.getTime() + 8 * 3600_000);
    expect(Number(cert.validBefore) * 1000).toBeGreaterThan(now.getTime() + 8 * 3600_000 - 2000);
    expect(cert.serial).toBe(issued.serial);

    const ca = await withTenant(tenantId, (tx) => listSshCaKeys(tx));
    expect(ca).toHaveLength(1);
    expect(cert.caBlob.equals(ca[0]!.publicBlob)).toBe(true);

    const event = await withTenant(tenantId, (tx) => tx.auditEvent.findFirstOrThrow({ where: { action: 'ssh.certificate_issued', outcome: 'success' } }));
    expect(event.payload).toMatchObject({
      serial: issued.serial.toString(),
      principals: ['jane@web-prod', 'deploy@web-prod'],
      keyFingerprint: issued.publicKeyFingerprint,
      validBefore: issued.validBefore.toISOString(),
    });
  });

  it('keeps the CA private key only sealed in the vault', async () => {
    const ca = await ensureSshCa(tenantId, provider);
    const pem = ca.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const body = pem.split('\n').slice(1, -2).join('');
    const rows = await withTenant(tenantId, async (tx) => ({
      key: await tx.signingKey.findFirstOrThrow({ where: { kind: 'ssh' } }),
      secrets: await tx.secret.findMany(),
    }));
    expect(rows.key.secretName).toBe(`signing:ssh:${ca.kid}`);
    expect(JSON.stringify(rows)).not.toContain(body);
    expect(rows.key.kid).toMatch(/^SHA256:/);
  });

  it('ends the certificate with the access grant that gives the application', async () => {
    const now = new Date();
    const endsAt = new Date(now.getTime() + 90 * 60_000);
    await withTenant(tenantId, async (tx) => {
      await assignApplication(tx, appId, { type: 'user', id: userId });
      const row = await tx.appAssignment.findFirstOrThrow({ where: { applicationId: appId, userId } });
      await tx.accessGrant.create({
        data: {
          tenantId,
          subjectPersonId: randomUUID(),
          resourceType: 'application',
          resourceId: appId,
          startsAt: now,
          endsAt,
          status: 'active',
          writtenRowIds: [row.id],
        },
      });
    });
    const issued = await issue({ now });
    expect(issued.limitedByAccessEnd).toBe(true);
    expect(issued.validBefore.getTime()).toBe(Math.floor(endsAt.getTime() / 1000) * 1000);
    const short = await issue({ now, lifetimeMinutes: 30 });
    expect(short.limitedByAccessEnd).toBe(false);
    expect(short.validBefore.getTime()).toBe(Math.floor((now.getTime() + 30 * 60_000) / 1000) * 1000);
  });

  it('lists revoked certificates in the KRL, and lapsed ones once the access ends', async () => {
    await withTenant(tenantId, (tx) => assignApplication(tx, appId, { type: 'user', id: userId }));
    const first = await issue();
    const second = await issue();
    await withTenant(tenantId, (tx) => revokeSshCertificate(tx, { id: first.id, actorUserId: userId, sourceIp: null }));
    let krl = parseKrl(await withTenant(tenantId, (tx) => sshRevokedKeys(tx)));
    expect(krl.revoked.flatMap((r) => r.serials)).toEqual([first.serial]);

    // Deactivating the login puts its live certificates in the list.
    await withTenant(tenantId, (tx) => tx.user.update({ where: { id: userId }, data: { status: 'inactive' } }));
    krl = parseKrl(await withTenant(tenantId, (tx) => sshRevokedKeys(tx)));
    expect(new Set(krl.revoked.flatMap((r) => r.serials))).toEqual(new Set([first.serial, second.serial]));
    const rows = await withTenant(tenantId, (tx) => listUnexpiredSshCertificates(tx, { userId }));
    expect(rows.find((r) => r.id === second.id)?.revokedReason).toBe('user_inactive');
  });

  it('revokes live certificates when the assignment is removed', async () => {
    await withTenant(tenantId, (tx) => assignApplication(tx, appId, { type: 'user', id: userId }));
    const issued = await issue();
    await withTenant(tenantId, (tx) => tx.appAssignment.deleteMany({ where: { applicationId: appId } }));
    expect(await withTenant(tenantId, (tx) => revokeLapsedSshCertificates(tx))).toBe(1);
    const row = await withTenant(tenantId, (tx) => tx.sshCertificate.findUniqueOrThrow({ where: { id: issued.id } }));
    expect(row.revokedReason).toBe('access_ended');
    const event = await withTenant(tenantId, (tx) => tx.auditEvent.findFirstOrThrow({ where: { action: 'ssh.certificate_revoked' } }));
    expect(event.payload).toMatchObject({ reason: 'access_ended', serial: issued.serial.toString() });
  });

  it('keeps trusting the outgoing CA for the overlap, and revokes under the CA that signed', async () => {
    await withTenant(tenantId, (tx) => assignApplication(tx, appId, { type: 'user', id: userId }));
    const before = await issue();
    const { incoming, outgoing } = await rotateSshCa(tenantId, provider, { actorUserId: userId, sourceIp: null });
    expect(outgoing?.kid).toBe(before.caKid);
    const keys = await withTenant(tenantId, (tx) => listSshCaKeys(tx));
    expect(keys.map((k) => k.status)).toEqual(['active', 'outgoing']);
    const after = await issue();
    expect(after.caKid).toBe(incoming.kid);
    await withTenant(tenantId, (tx) => revokeSshCertificate(tx, { id: before.id, actorUserId: userId, sourceIp: null }));
    const krl = parseKrl(await withTenant(tenantId, (tx) => sshRevokedKeys(tx)));
    expect(krl.revoked).toHaveLength(1);
    expect(krl.revoked[0]!.caBlob.equals(outgoing!.publicBlob)).toBe(true);
    // Past the overlap the old key is no longer listed.
    const later = new Date(Date.now() + 8 * 24 * 3600_000);
    expect((await withTenant(tenantId, (tx) => listSshCaKeys(tx, later))).map((k) => k.kid)).toEqual([incoming.kid]);
  });

  it('checks a server token, and a new one replaces the old', async () => {
    const first = await withTenant(tenantId, (tx) => rotateSshServerToken(tx, appId));
    expect(first.startsWith('syntra_ssh_')).toBe(true);
    expect(await withTenant(tenantId, (tx) => verifySshServerToken(tx, appId, first))).toBe(true);
    const second = await withTenant(tenantId, (tx) => rotateSshServerToken(tx, appId));
    expect(await withTenant(tenantId, (tx) => verifySshServerToken(tx, appId, first))).toBe(false);
    expect(await withTenant(tenantId, (tx) => verifySshServerToken(tx, appId, second))).toBe(true);
    const row = await withTenant(tenantId, (tx) => tx.sshConfig.findUniqueOrThrow({ where: { applicationId: appId } }));
    expect(JSON.stringify(row)).not.toContain(second.slice('syntra_ssh_'.length));
  });
});
