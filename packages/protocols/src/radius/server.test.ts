import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { RadiusTestClient } from './client.js';
import { Attr, RadiusCode, attribute, decodePacket, textValue } from './packet.js';
import { RadiusServer, type RadiusBackend, type RadiusRequestContext } from './server.js';

const SECRET = 'test-shared-secret';

interface TestClient {
  name: string;
}

const calls: RadiusRequestContext<TestClient>[] = [];
const logs: { level: string; message: string; fields: Record<string, unknown> }[] = [];
let known = true;
let secrets: { name: string; secret: string }[] = [{ name: 'vpn', secret: SECRET }];
let delayMs = 0;

const backend: RadiusBackend<TestClient> = {
  async clientsFor() {
    if (!known) return [];
    return secrets.map((s) => ({ client: { name: s.name }, secret: Buffer.from(s.secret) }));
  },
  describe(client) {
    return { client: client.name };
  },
  async authenticate(request) {
    calls.push(request);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (request.method !== 'pap') return { code: RadiusCode.accessReject, attributes: [] };
    if (request.userName === 'jane' && request.password?.toString() === 'right') {
      return { code: RadiusCode.accessAccept, attributes: [textValue(Attr.class, 'staff')] };
    }
    if (request.userName === 'otp' && !request.state) {
      return { code: RadiusCode.accessChallenge, attributes: [{ type: Attr.state, value: Buffer.from('state-1') }] };
    }
    return { code: RadiusCode.accessReject, attributes: [] };
  },
};

let server: RadiusServer<TestClient>;
let port: number;
let client: RadiusTestClient;

beforeAll(async () => {
  server = new RadiusServer({ backend, log: (level, fields, message) => logs.push({ level, fields, message }) });
  port = await server.listen(0, '127.0.0.1');
  client = new RadiusTestClient('127.0.0.1', port, SECRET);
});

afterAll(async () => {
  client.close();
  await server.close();
});

afterEach(() => {
  calls.length = 0;
  logs.length = 0;
  known = true;
  secrets = [{ name: 'vpn', secret: SECRET }];
  delayMs = 0;
});

describe('RadiusServer', () => {
  it('binds an ephemeral port', () => {
    expect(port).toBeGreaterThan(0);
    expect(port).not.toBe(1812);
  });

  it('accepts a PAP request, decrypting the password, and signs the answer', async () => {
    const response = await client.send({
      userName: 'jane',
      password: 'right',
      attributes: [textValue(Attr.nasIdentifier, 'fw-01'), { type: Attr.nasIpAddress, value: Buffer.from([192, 0, 2, 1]) }],
    });
    expect(response?.packet.code).toBe(RadiusCode.accessAccept);
    expect(response?.verified).toBe(true);
    expect(response?.packet.attributes[0]!.type).toBe(Attr.messageAuthenticator);
    expect(attribute(response!.packet, Attr.class)?.toString()).toBe('staff');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.password?.toString()).toBe('right');
    expect(calls[0]!.nasIdentifier).toBe('fw-01');
    expect(calls[0]!.nasIpAddress).toBe('192.0.2.1');
    expect(calls[0]!.remoteAddress).toBe('127.0.0.1');
  });

  it('rejects a wrong password with a signed Access-Reject', async () => {
    const response = await client.send({ userName: 'jane', password: 'wrong' });
    expect(response?.packet.code).toBe(RadiusCode.accessReject);
    expect(response?.verified).toBe(true);
  });

  it('answers a challenge with its State', async () => {
    const response = await client.send({ userName: 'otp', password: 'right' });
    expect(response?.packet.code).toBe(RadiusCode.accessChallenge);
    expect(response?.verified).toBe(true);
    expect(attribute(response!.packet, Attr.state)?.toString()).toBe('state-1');
  });

  it('drops a request without a Message-Authenticator, and logs it once', async () => {
    expect(await client.send({ userName: 'jane', password: 'right', withoutMessageAuthenticator: true }, 300)).toBeNull();
    expect(await client.send({ userName: 'jane', password: 'right', withoutMessageAuthenticator: true }, 300)).toBeNull();
    expect(calls).toHaveLength(0);
    const lines = logs.filter((l) => l.message.startsWith('radius request dropped: no Message-Authenticator'));
    expect(lines).toHaveLength(1);
    expect(lines[0]!.fields).toMatchObject({ remoteAddress: '127.0.0.1', client: 'vpn' });
  });

  it('drops a request signed with another secret', async () => {
    const other = new RadiusTestClient('127.0.0.1', port, 'not-the-secret-at-all-not-the-secret');
    try {
      expect(await other.send({ userName: 'jane', password: 'right' }, 300)).toBeNull();
    } finally {
      other.close();
    }
    expect(calls).toHaveLength(0);
    expect(logs.map((l) => l.message)).toContain('radius request dropped: Message-Authenticator does not verify, shared secret differs');
  });

  it('drops a request from an unknown address, logging it at most once a minute', async () => {
    known = false;
    for (let i = 0; i < 3; i++) expect(await client.send({ userName: 'jane', password: 'right' }, 200)).toBeNull();
    expect(calls).toHaveLength(0);
    expect(logs.filter((l) => l.message === 'radius request dropped: unknown client address')).toHaveLength(1);
  });

  it('picks the client whose secret verifies when several ranges hold the address', async () => {
    secrets = [
      { name: 'wide', secret: 'test-shared-secret-wide' },
      { name: 'vpn', secret: SECRET },
    ];
    const response = await client.send({ userName: 'jane', password: 'right' });
    expect(response?.verified).toBe(true);
    expect(calls[0]!.client.name).toBe('vpn');
  });

  it('drops malformed datagrams', async () => {
    expect(await client.sendRaw(Buffer.from('not radius at all'), 200)).toBeNull();
    const { packet } = client.build({ userName: 'jane', password: 'right' });
    packet[1 + 20] = 0; // User-Name length 0
    expect(await client.sendRaw(packet, 200)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('replays the cached answer to a retransmission without deciding twice', async () => {
    const built = client.build({ userName: 'jane', password: 'right' });
    const first = await client.sendRaw(built.packet);
    const second = await client.sendRaw(built.packet);
    expect(first).not.toBeNull();
    expect(second).toEqual(first);
    expect(calls).toHaveLength(1);
  });

  it('drops a retransmission that arrives while the first is being decided', async () => {
    delayMs = 300;
    const built = client.build({ userName: 'jane', password: 'right' });
    const first = client.sendRaw(built.packet, 1000);
    await new Promise((r) => setTimeout(r, 50));
    const second = client.sendRaw(built.packet, 1000);
    const [a, b] = await Promise.all([first, second]);
    expect(decodePacket(a!).code).toBe(RadiusCode.accessAccept);
    expect(b).toEqual(a);
    expect(calls).toHaveLength(1);
  });

  it('passes CHAP and EAP through as such, for the backend to refuse', async () => {
    const chap = await client.send({ userName: 'jane', attributes: [{ type: Attr.chapPassword, value: Buffer.alloc(17) }] });
    const eap = await client.send({ userName: 'jane', attributes: [{ type: Attr.eapMessage, value: Buffer.from([2, 1, 0, 5, 1]) }] });
    expect(chap?.packet.code).toBe(RadiusCode.accessReject);
    expect(eap?.packet.code).toBe(RadiusCode.accessReject);
    expect(calls.map((c) => c.method)).toEqual(['chap', 'eap']);
    expect(calls[0]!.password).toBeNull();
  });

  it('answers Status-Server with a signed Access-Accept', async () => {
    const response = await client.send({ code: RadiusCode.statusServer });
    expect(response?.packet.code).toBe(RadiusCode.accessAccept);
    expect(response?.verified).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('ignores Accounting-Request', async () => {
    expect(await client.send({ code: RadiusCode.accountingRequest, userName: 'jane' }, 200)).toBeNull();
  });
});
