import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as OTPAuth from 'otpauth';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase, verifyTestEmailDomains } from '@syntra/db/src/test-support.js';
import {
  TOTP_PERIOD_SECONDS,
  addMember,
  assignApplication,
  beginTotpEnrolment,
  confirmTotpEnrolment,
  createAppPassword,
  createApplication,
  createGroup,
  createRadiusClient,
  createUser,
  hashPassword,
  installTotpVerifier,
  localMasterKeyProvider,
  prepareAppPassword,
  rotateRadiusClientSecret,
  setPasswordHash,
  upsertRadiusConfig,
} from '@syntra/core';
import { Attr, RadiusCode, RadiusServer, attribute } from '@syntra/protocols/radius';
import { RadiusTestClient } from '@syntra/protocols/radius/client';
import { createRadiusBackend } from './backend.js';
import type { RadiusClientEntry } from './client-registry.js';
import { defaultRadiusBackendDeps, radiusClientRegistry } from './wiring.js';

/**
 * The RADIUS listener end to end: a RADIUS client against the real listener
 * on an ephemeral port on 127.0.0.1, the real `authorize()`, and the database.
 */

const provider = localMasterKeyProvider(Buffer.alloc(32, 5));
let server: RadiusServer<RadiusClientEntry>;
let port: number;
const logs: string[] = [];

let tenantId: string;
let appId: string;
let clientId: string;
let janeId: string;
let secret: string;
let appPassword: string;
let client: RadiusTestClient;

const onPath = (command: string) => spawnSync(command, ['-v'], { stdio: 'ignore' }).error === undefined;

beforeAll(async () => {
  installTotpVerifier(provider);
  const log = (_level: string, _fields: unknown, message: string) => logs.push(message);
  server = new RadiusServer({
    backend: createRadiusBackend(
      // Clients are read on every request: each test resets the database.
      defaultRadiusBackendDeps({ registry: radiusClientRegistry(provider, log, -1), rateLimit: null, limits: { perAddress: 1000, perTenant: 1000 }, log }),
    ),
    log,
  });
  port = await server.listen(0, '127.0.0.1');
});
afterAll(() => server.close());

beforeEach(async () => {
  logs.length = 0;
  await resetDatabase();
  const tenant = await prisma.tenant.create({ data: { name: 'acme', slug: 'acme' } });
  tenantId = tenant.id;
  await verifyTestEmailDomains(tenantId);
  const made = await withTenant(tenantId, async (tx) => {
    const app = await createApplication(tx, { name: 'VPN', slug: 'vpn', type: 'radius', visibility: 'hidden' });
    const jane = await createUser(tx, { login: 'jane', email: 'jane@acme.test', displayName: 'Jane Doe' });
    await createUser(tx, { login: 'john', email: 'john@acme.test', displayName: 'John Smith' });
    await assignApplication(tx, app.id, { type: 'user', id: jane.id });
    const admins = await createGroup(tx, 'Network admins');
    await addMember(tx, admins.id, jane.id);
    await upsertRadiusConfig(tx, app.id, {
      primaryPasswordAllowed: false,
      totpRequired: false,
      replyAttributes: [
        { attribute: 'Session-Timeout', value: '3600', groupId: null },
        { attribute: 'Class', value: 'netadmin', groupId: admins.id },
      ],
    });
    const nas = await createRadiusClient(tx, provider, { applicationId: app.id, name: 'vpn-gw', address: '127.0.0.1/32', createdBy: null });
    return { appId: app.id, janeId: jane.id, clientId: nas.client.id, secret: nas.secret };
  });
  ({ appId, janeId, clientId, secret } = made);
  const hash = await hashPassword('jane-primary');
  await withTenant(tenantId, (tx) => setPasswordHash(tx, janeId, hash));
  const pw = await prepareAppPassword();
  await withTenant(tenantId, (tx) =>
    createAppPassword(tx, { userId: janeId, applicationId: appId, name: 'laptop', publicId: pw.publicId, hash: pw.hash, expiresAt: null, createdBy: janeId }),
  );
  appPassword = pw.password;
  client?.close();
  client = new RadiusTestClient('127.0.0.1', port, secret);
});

describe('RADIUS listener', () => {
  it('accepts an app password with the configured reply attributes, and audits it', async () => {
    const response = await client.send({ userName: 'jane', password: appPassword, attributes: [{ type: Attr.nasIdentifier, value: Buffer.from('fw-01') }] });
    expect(response?.packet.code).toBe(RadiusCode.accessAccept);
    expect(response?.verified).toBe(true);
    expect(attribute(response!.packet, Attr.class)?.toString()).toBe('netadmin');
    expect(attribute(response!.packet, Attr.sessionTimeout)?.readUInt32BE(0)).toBe(3600);
    const event = await withTenant(tenantId, (tx) => tx.auditEvent.findFirstOrThrow({ where: { action: 'radius.auth' } }));
    expect(event).toMatchObject({ outcome: 'success', actorUserId: janeId, targetId: appId, sourceIp: '127.0.0.1' });
    expect(event.payload).toMatchObject({ login: 'jane', client: 'vpn-gw', clientId, nasIdentifier: 'fw-01' });
  });

  it('rejects a wrong password, the primary password while it is not allowed, and an unassigned person', async () => {
    for (const [userName, password] of [
      ['jane', 'sap_aaaaaaaa_aaaaa-aaaaa-aaaaa-aaaaa-aaaaa'],
      ['jane', 'jane-primary'],
      ['john', 'anything'],
    ] as const) {
      const response = await client.send({ userName, password });
      expect(response?.packet.code).toBe(RadiusCode.accessReject);
      expect(response?.verified).toBe(true);
    }
    expect(logs.filter((m) => m === 'radius auth failed: wrong password or unknown login')).toHaveLength(3);
  });

  it('drops requests signed with another secret, and from an address with no client', async () => {
    const wrong = new RadiusTestClient('127.0.0.1', port, 'x'.repeat(40));
    try {
      expect(await wrong.send({ userName: 'jane', password: appPassword }, 300)).toBeNull();
    } finally {
      wrong.close();
    }
    await withTenant(tenantId, (tx) => tx.radiusClient.updateMany({ data: { address: '192.0.2.0/24' } }));
    expect(await client.send({ userName: 'jane', password: appPassword }, 300)).toBeNull();
    expect(logs).toContain('radius request dropped: unknown client address');
  });

  it('stops accepting the old secret once it is rotated', async () => {
    const rotated = await withTenant(tenantId, (tx) => rotateRadiusClientSecret(tx, provider, { applicationId: appId, clientId }));
    expect(await client.send({ userName: 'jane', password: appPassword }, 300)).toBeNull();
    const fresh = new RadiusTestClient('127.0.0.1', port, rotated!.secret);
    try {
      expect((await fresh.send({ userName: 'jane', password: appPassword }))?.packet.code).toBe(RadiusCode.accessAccept);
    } finally {
      fresh.close();
    }
  });

  it('rejects CHAP and EAP with a log line naming the method', async () => {
    expect((await client.send({ userName: 'jane', attributes: [{ type: Attr.chapPassword, value: Buffer.alloc(17) }] }))?.packet.code).toBe(
      RadiusCode.accessReject,
    );
    expect((await client.send({ userName: 'jane', attributes: [{ type: Attr.eapMessage, value: Buffer.from([2, 0, 0, 5, 1]) }] }))?.packet.code).toBe(
      RadiusCode.accessReject,
    );
    expect(logs).toEqual(
      expect.arrayContaining(['radius auth failed: CHAP is not supported, use PAP', 'radius auth failed: EAP (802.1X) is not supported, use PAP']),
    );
  });

  describe('with an authenticator code', () => {
    let totpSecret: string;
    const code = () =>
      OTPAuth.TOTP.generate({ secret: OTPAuth.Secret.fromBase32(totpSecret), period: TOTP_PERIOD_SECONDS, digits: 6, algorithm: 'SHA1', timestamp: Date.now() });

    beforeEach(async () => {
      await withTenant(tenantId, (tx) => tx.radiusConfig.updateMany({ data: { totpRequired: true } }));
      const enrolment = await withTenant(tenantId, (tx) => beginTotpEnrolment(tx, provider, janeId));
      const earlier = new Date(Date.now() - 5 * 60_000);
      const first = OTPAuth.TOTP.generate({
        secret: OTPAuth.Secret.fromBase32(enrolment.secret),
        period: TOTP_PERIOD_SECONDS,
        digits: 6,
        algorithm: 'SHA1',
        timestamp: earlier.getTime(),
      });
      await confirmTotpEnrolment(tenantId, provider, janeId, first, earlier);
      totpSecret = enrolment.secret;
    });

    it('challenges after the password, then accepts the code with the State, once', async () => {
      const challenge = await client.send({ userName: 'jane', password: appPassword });
      expect(challenge?.packet.code).toBe(RadiusCode.accessChallenge);
      expect(challenge?.verified).toBe(true);
      const state = attribute(challenge!.packet, Attr.state)!;
      expect(attribute(challenge!.packet, Attr.replyMessage)?.toString()).toBe('Enter the code from your authenticator app.');

      const accepted = await client.send({ userName: 'jane', password: code(), state });
      expect(accepted?.packet.code).toBe(RadiusCode.accessAccept);
      expect(attribute(accepted!.packet, Attr.class)?.toString()).toBe('netadmin');

      const replayed = await client.send({ userName: 'jane', password: code(), state });
      expect(replayed?.packet.code).toBe(RadiusCode.accessReject);
      expect(logs).toContain('radius auth failed: State is unknown, expired or from another client or login');
    });

    it('rejects a wrong code, a State for another login, and a code in place of the password', async () => {
      const challenge = await client.send({ userName: 'jane', password: appPassword });
      const state = attribute(challenge!.packet, Attr.state)!;
      expect((await client.send({ userName: 'jane', password: '000000', state }))?.packet.code).toBe(RadiusCode.accessReject);
      expect(logs).toContain('radius auth failed: wrong authenticator code');

      const again = await client.send({ userName: 'jane', password: appPassword });
      const second = attribute(again!.packet, Attr.state)!;
      expect((await client.send({ userName: 'john', password: code(), state: second }))?.packet.code).toBe(RadiusCode.accessReject);

      // "password,code" in one field is a wrong password, nothing more.
      expect((await client.send({ userName: 'jane', password: `${appPassword},${code()}` }))?.packet.code).toBe(RadiusCode.accessReject);
    });
  });

  it.skipIf(!onPath('radclient'))('answers radclient', async () => {
    const input = `User-Name = "jane"\nUser-Password = "${appPassword}"\nMessage-Authenticator = 0x00\n`;
    const result = spawnSync('radclient', ['-x', `127.0.0.1:${port}`, 'auth', secret], { input, encoding: 'utf8', timeout: 10_000 });
    expect(result.stdout).toContain('Access-Accept');
  });
});
