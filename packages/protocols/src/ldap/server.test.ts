import net from 'node:net';
import type { TLSSocket } from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Client,
  ConfidentialityRequiredError,
  InsufficientAccessError,
  InvalidCredentialsError,
  NoSuchObjectError,
  SizeLimitExceededError,
  UnwillingToPerformError,
  type Entry,
} from 'ldapts';
import { LdapServer, type LdapBackend } from './server.js';
import type { DirectoryEntry } from './entry.js';
import { testTlsMaterial } from './test-tls.js';
import { CONSTRUCTED, CONTEXT, TAG_SEQUENCE, constructed, decodeInteger, encodeBoolean, encodeEnumerated, encodeInteger, encodeString, readChildren, readElement, tlv } from './ber.js';
import { Op } from './protocol.js';

const BASE = 'dc=acme,dc=syntra';

function person(uid: string, cn: string, sn: string, extra: Record<string, string[]> = {}): DirectoryEntry {
  return {
    dn: `uid=${uid},ou=people,${BASE}`,
    attributes: {
      objectClass: ['top', 'person', 'organizationalPerson', 'inetOrgPerson'],
      uid: [uid],
      cn: [cn],
      sn: [sn],
      mail: [`${uid}@acme.test`],
      ...extra,
    },
    operational: { entryUUID: [`00000000-0000-4000-8000-${uid.padStart(12, '0').slice(-12)}`] },
  };
}

const PEOPLE: DirectoryEntry[] = [
  person('jane', 'Jane Doe', 'Doe', { memberOf: [`cn=admins,ou=groups,${BASE}`] }),
  person('john', 'John Smith', 'Smith'),
  ...Array.from({ length: 25 }, (_, i) => person(`user${i}`, `User ${i}`, `Number${i}`)),
];

const TREE: DirectoryEntry[] = [
  { dn: BASE, attributes: { objectClass: ['top', 'domain'], dc: ['acme'] } },
  { dn: `ou=people,${BASE}`, attributes: { objectClass: ['top', 'organizationalUnit'], ou: ['people'] } },
  { dn: `ou=groups,${BASE}`, attributes: { objectClass: ['top', 'organizationalUnit'], ou: ['groups'] } },
  ...PEOPLE,
  {
    dn: `cn=admins,ou=groups,${BASE}`,
    attributes: { objectClass: ['top', 'groupOfNames'], cn: ['admins'], member: [`uid=jane,ou=people,${BASE}`] },
  },
];

const backend: LdapBackend<string> = {
  async bind(_conn, name, password) {
    if (name.toLowerCase() === `uid=jane,ou=people,${BASE}` && password === 'right') return { ok: true, identity: 'jane' };
    return { ok: false, code: 49, message: 'Invalid credentials.' };
  },
  async entries() {
    return TREE;
  },
  namingContexts() {
    return [BASE];
  },
};

let server: LdapServer<string>;
let plainPort: number;
let tlsPort: number;
let insecureServer: LdapServer<string>;
let insecurePort: number;
// A getter: ldapts writes the upgraded socket into the options object it is
// handed for StartTLS, so a shared object would carry a dead socket along.
const tls = () => ({ rejectUnauthorized: false });

beforeAll(async () => {
  const material = await testTlsMaterial();
  server = new LdapServer({ backend, tls: material, messageTimeoutMs: 300, maxSearchEntries: 20 });
  plainPort = await server.listenPlain(0, '127.0.0.1');
  tlsPort = await server.listenTls(0, '127.0.0.1');
  // For the search tests that do not care about TLS.
  insecureServer = new LdapServer({ backend, requireTlsForBind: false, maxSearchEntries: 20 });
  insecurePort = await insecureServer.listenPlain(0, '127.0.0.1');
});

afterAll(async () => {
  await server.close();
  await insecureServer.close();
});

function ldaps(): Client {
  return new Client({ url: `ldaps://127.0.0.1:${tlsPort}`, tlsOptions: tls(), timeout: 5000, connectTimeout: 5000 });
}

async function bound(): Promise<Client> {
  const client = new Client({ url: `ldap://127.0.0.1:${insecurePort}`, timeout: 5000 });
  await client.bind(`uid=jane,ou=people,${BASE}`, 'right');
  return client;
}

const uids = (entries: Entry[]) => entries.map((e) => String(e.uid)).sort();

describe('bind', () => {
  it('accepts the right password over LDAPS', async () => {
    const client = ldaps();
    await client.bind(`uid=jane,ou=people,${BASE}`, 'right');
    await client.unbind();
  });

  it('refuses a wrong password', async () => {
    const client = ldaps();
    await expect(client.bind(`uid=jane,ou=people,${BASE}`, 'wrong')).rejects.toBeInstanceOf(InvalidCredentialsError);
    await client.unbind();
  });

  it('refuses an empty password rather than treating it as anonymous', async () => {
    const client = ldaps();
    await expect(client.bind(`uid=jane,ou=people,${BASE}`, '')).rejects.toBeInstanceOf(UnwillingToPerformError);
    await client.unbind();
  });

  it('refuses a password bind without TLS', async () => {
    const client = new Client({ url: `ldap://127.0.0.1:${plainPort}`, timeout: 5000 });
    await expect(client.bind(`uid=jane,ou=people,${BASE}`, 'right')).rejects.toBeInstanceOf(ConfidentialityRequiredError);
    await client.unbind();
  });

  it('accepts a password bind after StartTLS', async () => {
    const client = new Client({ url: `ldap://127.0.0.1:${plainPort}`, timeout: 5000 });
    await client.startTLS(tls());
    await client.bind(`uid=jane,ou=people,${BASE}`, 'right');
    const { searchEntries } = await client.search(BASE, { scope: 'base' });
    expect(searchEntries).toHaveLength(1);
    await client.unbind();
  });

  it('a failed bind leaves the connection anonymous', async () => {
    const client = await bound();
    await expect(client.bind(`uid=jane,ou=people,${BASE}`, 'wrong')).rejects.toBeInstanceOf(InvalidCredentialsError);
    await expect(client.search(BASE, { scope: 'base' })).rejects.toBeInstanceOf(InsufficientAccessError);
    await client.unbind();
  });
});

describe('root DSE', () => {
  it('answers anonymously, naming no context until bound', async () => {
    const client = ldaps();
    const { searchEntries } = await client.search('', { scope: 'base', attributes: ['*', '+'] });
    expect(searchEntries[0]).toMatchObject({
      supportedLDAPVersion: '3',
      supportedControl: '1.2.840.113556.1.4.319',
      supportedExtension: ['1.3.6.1.4.1.1466.20037', '1.3.6.1.4.1.4203.1.11.3'],
    });
    expect(searchEntries[0]!.namingContexts).toBeUndefined();
    await client.bind(`uid=jane,ou=people,${BASE}`, 'right');
    const after = await client.search('', { scope: 'base' });
    expect(after.searchEntries[0]!.namingContexts).toBe(BASE);
    await client.unbind();
  });

  it('answers Who am I? with the bind DN, and empty when anonymous', async () => {
    const client = ldaps();
    expect((await client.exop('1.3.6.1.4.1.4203.1.11.3')).value ?? '').toBe('');
    await client.bind(`uid=jane,ou=people,${BASE}`, 'right');
    expect((await client.exop('1.3.6.1.4.1.4203.1.11.3')).value).toBe(`dn:uid=jane,ou=people,${BASE}`);
    await client.unbind();
  });

  it('refuses anything else to an anonymous connection', async () => {
    const client = ldaps();
    await expect(client.search(BASE, {})).rejects.toBeInstanceOf(InsufficientAccessError);
    await client.unbind();
  });
});

describe('search', () => {
  let client: Client;
  beforeAll(async () => {
    client = await bound();
  });
  afterAll(async () => {
    await client.unbind();
  });

  const find = async (filter: string, base = `ou=people,${BASE}`) =>
    uids((await client.search(base, { scope: 'sub', filter, sizeLimit: 0, paged: { pageSize: 100 } })).searchEntries.filter((e) => e.uid));

  it('equalityMatch', async () => {
    expect(await find('(uid=JANE)')).toEqual(['jane']);
  });

  it('present', async () => {
    expect((await find('(memberOf=*)'))).toEqual(['jane']);
  });

  it('substrings', async () => {
    expect(await find('(cn=J*)')).toEqual(['jane', 'john']);
    expect(await find('(cn=*Smi*)')).toEqual(['john']);
    expect(await find('(mail=*@acme.test)')).toHaveLength(27);
  });

  it('and, or, not', async () => {
    expect(await find('(&(objectClass=inetOrgPerson)(|(uid=jane)(uid=john)))')).toEqual(['jane', 'john']);
    expect(await find('(&(cn=J*)(!(uid=jane)))')).toEqual(['john']);
  });

  it('approxMatch as equality', async () => {
    expect(await find('(sn~=doe)')).toEqual(['jane']);
  });

  it('DN-valued attributes', async () => {
    expect(await find(`(memberOf=CN=Admins,OU=Groups,${BASE.toUpperCase()})`)).toEqual(['jane']);
  });

  it('>= and <=', async () => {
    expect(await find('(&(uid>=user2)(uid<=user22))')).toEqual(['user2', 'user20', 'user21', 'user22']);
    expect(await find('(sn<=DOE)')).toEqual(['jane']);
  });

  it('extensible match matches nothing, without an error', async () => {
    expect(await find('(cn:caseExactMatch:=Jane Doe)')).toEqual([]);
  });

  it('scopes', async () => {
    const base = await client.search(BASE, { scope: 'base' });
    expect(base.searchEntries.map((e) => e.dn)).toEqual([BASE]);
    const one = await client.search(BASE, { scope: 'one' });
    expect(one.searchEntries.map((e) => e.dn).sort()).toEqual([`ou=groups,${BASE}`, `ou=people,${BASE}`]);
    const sub = await client.search(`ou=groups,${BASE}`, { scope: 'sub' });
    expect(sub.searchEntries.map((e) => e.dn)).toEqual([`ou=groups,${BASE}`, `cn=admins,ou=groups,${BASE}`]);
  });

  it('noSuchObject for a base outside the tree', async () => {
    await expect(client.search('dc=other,dc=syntra', {})).rejects.toBeInstanceOf(NoSuchObjectError);
    await expect(client.search(`uid=nobody,ou=people,${BASE}`, { scope: 'base' })).rejects.toBeInstanceOf(NoSuchObjectError);
  });

  it('returns requested attributes only, operational ones by name', async () => {
    const { searchEntries } = await client.search(`uid=jane,ou=people,${BASE}`, { scope: 'base', attributes: ['mail', 'entryUUID'] });
    expect(Object.keys(searchEntries[0]!).sort()).toEqual(['dn', 'entryUUID', 'mail']);
  });

  // ldapts hands back the entries that arrived before sizeLimitExceeded.
  it('honours sizeLimit', async () => {
    const { searchEntries } = await client.search(`ou=people,${BASE}`, { filter: '(uid=*)', sizeLimit: 3 });
    expect(searchEntries).toHaveLength(3);
  });

  it('caps an unpaged search at the server limit', async () => {
    await expect(client.search(`ou=people,${BASE}`, { filter: '(uid=*)' })).rejects.toBeInstanceOf(SizeLimitExceededError);
  });

  it('pages', async () => {
    const pages: number[] = [];
    const seen: string[] = [];
    for await (const page of client.searchPaginated(`ou=people,${BASE}`, { filter: '(uid=*)', paged: { pageSize: 10 } })) {
      pages.push(page.searchEntries.length);
      seen.push(...page.searchEntries.map((e) => String(e.uid)));
    }
    expect(pages).toEqual([10, 10, 7]);
    expect(new Set(seen).size).toBe(27);
  });

  it('refuses every write operation', async () => {
    const refused = [
      client.add(`uid=new,ou=people,${BASE}`, { objectClass: 'inetOrgPerson', uid: 'new', cn: 'New', sn: 'New' }),
      client.modify(`uid=jane,ou=people,${BASE}`, []),
      client.del(`uid=jane,ou=people,${BASE}`),
      client.modifyDN(`uid=jane,ou=people,${BASE}`, 'uid=janet'),
      client.compare(`uid=jane,ou=people,${BASE}`, 'uid', 'jane'),
    ];
    for (const op of refused) await expect(op).rejects.toBeInstanceOf(UnwillingToPerformError);
  });
});

// ------------------------------------------------------------ raw sockets

function rawConnect(port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => resolve(socket));
    socket.on('error', reject);
  });
}

function closed(socket: net.Socket | TLSSocket, ms = 3000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => reject(new Error('connection stayed open')), ms);
    socket.on('data', (c: Buffer) => chunks.push(c));
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
  });
}

describe('malformed input', () => {
  it('closes the connection on bytes that are not BER', async () => {
    const socket = await rawConnect(plainPort);
    const done = closed(socket);
    socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
    const received = await done;
    // A notice of disconnection, then nothing.
    expect(received.includes(Buffer.from('1.3.6.1.4.1.1466.20036'))).toBe(true);
  });

  it('closes the connection on an indefinite length', async () => {
    const socket = await rawConnect(plainPort);
    const done = closed(socket);
    socket.write(Buffer.from('3080020101', 'hex'));
    await done;
  });

  it('closes the connection on a message over the size cap', async () => {
    const socket = await rawConnect(plainPort);
    const done = closed(socket);
    socket.write(Buffer.from('3084001fffff', 'hex'));
    await done;
  });

  it('closes the connection on a well-framed message that is not LDAP', async () => {
    const socket = await rawConnect(plainPort);
    const done = closed(socket);
    socket.write(constructed(TAG_SEQUENCE, [encodeString('not an id')]));
    await done;
  });

  it('closes the connection when a message never completes', async () => {
    const socket = await rawConnect(plainPort);
    const done = closed(socket);
    socket.write(Buffer.from('30820100', 'hex'));
    await done;
  });

  it('closes the connection on an unknown operation', async () => {
    const socket = await rawConnect(plainPort);
    const done = closed(socket);
    socket.write(constructed(TAG_SEQUENCE, [encodeInteger(1), constructed(0x40 | 0x20 | 30, [])]));
    await done;
  });

  it('answers a critical control it does not know', async () => {
    const client = await bound();
    const bindLike = constructed(TAG_SEQUENCE, [
      encodeInteger(5),
      constructed(Op.bindRequest, [encodeInteger(3), encodeString(''), tlv(CONTEXT | 0, Buffer.alloc(0))]),
      constructed(CONTEXT | CONSTRUCTED | 0, [constructed(TAG_SEQUENCE, [encodeString('1.2.3.4'), tlv(0x01, Buffer.from([0xff]))])]),
    ]);
    await client.unbind();
    const socket = await rawConnect(insecurePort);
    const reply = new Promise<Buffer>((resolve) => socket.once('data', resolve));
    socket.write(bindLike);
    const buf = await reply;
    // resultCode 12, unavailableCriticalExtension.
    expect(buf.includes(Buffer.from([0x0a, 0x01, 0x0c]))).toBe(true);
    socket.destroy();
  });
});

describe('abandon', () => {
  const rootSearch = (id: number) =>
    constructed(TAG_SEQUENCE, [
      encodeInteger(id),
      constructed(Op.searchRequest, [
        encodeString(''),
        encodeEnumerated(0),
        encodeEnumerated(0),
        encodeInteger(0),
        encodeInteger(0),
        encodeBoolean(false),
        tlv(CONTEXT | 7, Buffer.from('objectClass')),
        constructed(TAG_SEQUENCE, []),
      ]),
    ]);

  it('drops a queued search abandoned before it runs', async () => {
    const socket = await rawConnect(insecurePort);
    const ids: number[] = [];
    let buffer = Buffer.alloc(0);
    const done = new Promise<void>((resolve) => {
      socket.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length > 0) {
          const el = readElement(buffer);
          const [id, op] = readChildren(el);
          if (op!.tag === Op.searchResultDone) ids.push(decodeInteger(id!));
          buffer = buffer.subarray(el.end);
        }
        if (ids.includes(4)) resolve();
      });
    });
    socket.write(Buffer.concat([rootSearch(2), rootSearch(3), tlv(TAG_SEQUENCE, Buffer.concat([encodeInteger(9), tlv(Op.abandonRequest, Buffer.from([3]))])), rootSearch(4)]));
    await done;
    expect(ids).toEqual([2, 4]);
    socket.destroy();
  });
});

describe('limits', () => {
  it('refuses connections over the per-address cap', async () => {
    const small = new LdapServer({ backend, maxConnectionsPerAddress: 1 });
    const port = await small.listenPlain(0, '127.0.0.1');
    const first = await rawConnect(port);
    const second = await rawConnect(port);
    await closed(second);
    first.destroy();
    await small.close();
  });

  it('closes an idle connection', async () => {
    const idle = new LdapServer({ backend, idleTimeoutMs: 200 });
    const port = await idle.listenPlain(0, '127.0.0.1');
    const socket = await rawConnect(port);
    await closed(socket);
    await idle.close();
  });

  it('StartTLS is refused where no certificate is configured', async () => {
    const client = new Client({ url: `ldap://127.0.0.1:${insecurePort}`, timeout: 5000 });
    await expect(client.startTLS(tls())).rejects.toThrow();
    await client.unbind();
  });
});
