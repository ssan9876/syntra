import { beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetAccessTokens, readRetry } from '../../http/client.js';
import { setOutboundDemoMode } from '../../net/demo.js';
import { personSourceConfigSchemaFor, personSourceConnectorFor, personSourceCredentialFields } from '../registry.js';
import type { PersonSnapshotRecord } from '../types.js';
import { httpJsonSourceConnector, redactSourceCredential } from './connector.js';
import { httpJsonSourceConfigSchema, personSourceDocument, type PersonSourceDocument } from './document.js';

interface Seen {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string | undefined;
}

type Answer = { status?: number; body: unknown; headers?: Record<string, string> };

let answer: (request: Seen) => Answer;
let seen: Seen[];

vi.mock('../../net/guarded-fetch.js', () => ({
  guardedFetch: () => async (url: string | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const request: Seen = {
      method: init?.method ?? 'GET',
      url: new URL(String(url)),
      headers,
      body: init?.body === undefined || init.body === null ? undefined : String(init.body),
    };
    seen.push(request);
    const result = answer(request);
    return new Response(typeof result.body === 'string' ? result.body : JSON.stringify(result.body), {
      status: result.status ?? 200,
      headers: { 'content-type': 'application/json', ...(result.headers ?? {}) },
    });
  },
}));

const SECRET = 'hr-api-credential-0123456789';

const document = (over: Partial<PersonSourceDocument> = {}): PersonSourceDocument => ({
  name: 'Example HR',
  version: 1,
  baseUrl: 'https://hr.example.test/api',
  auth: { type: 'bearer' },
  people: {
    list: { path: '/people', itemsAt: 'items' },
    columns: {
      employeeId: 'id',
      firstName: 'name.first',
      startDate: { at: 'employment.start', as: 'date' },
      endDate: { at: 'employment.end', as: 'date' },
      department: 'employment.department',
    },
  },
  ...over,
});

const config = (doc: PersonSourceDocument = document(), over: Record<string, unknown> = {}) => ({
  ...httpJsonSourceConfigSchema.parse({ document: doc, ...over }),
  credential: SECRET,
});

const collect = async (source: AsyncIterable<PersonSnapshotRecord>) => {
  const out: PersonSnapshotRecord[] = [];
  for await (const record of source) out.push(record);
  return out;
};

const person = (id: number) => ({
  id,
  name: { first: `Person ${id}` },
  employment: { start: '2024-03-01T00:00:00+01:00', end: null, department: 'Sales' },
});

const people = (count: number, from = 1) => Array.from({ length: count }, (_, index) => person(from + index));

beforeEach(() => {
  seen = [];
  answer = () => ({ body: { items: [] } });
  forgetAccessTokens();
  setOutboundDemoMode(false);
  vi.spyOn(readRetry, 'sleep').mockResolvedValue(undefined);
});

describe('the httpJson person source', () => {
  it('is a registered source type with its own config schema', () => {
    expect(personSourceConnectorFor('httpJson')).toBeDefined();
    const parsed = personSourceConfigSchemaFor('httpJson').parse({ document: document() });
    expect(parsed).toMatchObject({ maxRecords: 200_000, document: { timeoutMs: 60_000, allowPrivateAddresses: false } });
  });

  it('passes the vault credential whole, even one holding a PEM key', () => {
    const key = '{"private_key":"-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----"}';
    expect(personSourceCredentialFields('httpJson', key)).toEqual({ credential: key });
    expect(personSourceCredentialFields('sftpDelimited', 'hunter22')).toEqual({ password: 'hunter22' });
  });

  it('reads each item as one row of text columns', async () => {
    answer = () => ({ body: { items: [person(7), { id: 'A-8', name: null, employment: { start: '2023-01-15' } }] } });
    const records = await collect(httpJsonSourceConnector.read(config()));
    expect(records).toEqual([
      {
        externalId: 'record-1',
        fields: { employeeId: '7', firstName: 'Person 7', startDate: '2024-03-01', endDate: '', department: 'Sales' },
        contracts: [],
      },
      {
        externalId: 'record-2',
        fields: { employeeId: 'A-8', firstName: '', startDate: '2023-01-15', endDate: '', department: '' },
        contracts: [],
      },
    ]);
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(seen[0]?.url.href).toBe('https://hr.example.test/api/people');
  });

  it('reads a value named in emptyValues as empty', async () => {
    const doc = document();
    doc.people.emptyValues = ['0000-00-00', 'N/A'];
    answer = () => ({
      body: { items: [{ id: 1, name: { first: 'N/A' }, employment: { start: '2024-01-01', end: '0000-00-00' } }] },
    });
    const [record] = await collect(httpJsonSourceConnector.read(config(doc)));
    expect(record?.fields).toMatchObject({ firstName: '', endDate: '', startDate: '2024-01-01' });
  });

  it('marks a record whose column is an object as a read failure, and keeps it', async () => {
    answer = () => ({ body: { items: [{ id: 1, name: { first: { text: 'Jane' } } }, 'not an object'] } });
    const records = await collect(httpJsonSourceConnector.read(config()));
    expect(records).toHaveLength(2);
    expect(records[0]?.readFailure).toBe('Column "firstName" is not a single value.');
    expect(records[1]?.readFailure).toBe('The record is not a JSON object.');
  });

  it('follows a cursor to the last page', async () => {
    const doc = document();
    doc.people.list.paging = { style: 'cursor', nextAt: 'next', kind: 'token', tokenParam: 'cursor' };
    answer = ({ url }) =>
      url.searchParams.get('cursor') === null
        ? { body: { items: people(2), next: 'page-2' } }
        : { body: { items: people(1, 3), next: null } };
    const records = await collect(httpJsonSourceConnector.read(config(doc)));
    expect(records.map((record) => record.fields.employeeId)).toEqual(['1', '2', '3']);
    expect(seen[1]?.url.searchParams.get('cursor')).toBe('page-2');
  });

  it('walks offset pages to the stated total', async () => {
    const doc = document();
    doc.people.list.paging = { style: 'offset', pageSize: 2, totalAt: 'total' };
    const all = people(5);
    answer = ({ url }) => {
      const offset = Number(url.searchParams.get('offset'));
      return { body: { total: all.length, items: all.slice(offset, offset + 2) } };
    };
    const records = await collect(httpJsonSourceConnector.read(config(doc)));
    expect(records).toHaveLength(5);
    expect(seen.map((request) => request.url.searchParams.get('offset'))).toEqual(['0', '2', '4']);
  });

  it('walks numbered pages to the first empty one', async () => {
    const doc = document();
    doc.people.list.paging = { style: 'page', pageSize: 2 };
    const all = people(3);
    answer = ({ url }) => {
      const page = Number(url.searchParams.get('page'));
      return { body: { items: all.slice((page - 1) * 2, page * 2) } };
    };
    const records = await collect(httpJsonSourceConnector.read(config(doc)));
    expect(records).toHaveLength(3);
    expect(seen.map((request) => request.url.searchParams.get('page'))).toEqual(['1', '2', '3']);
  });

  it('follows the Link header', async () => {
    const doc = document();
    doc.people.list.paging = { style: 'link' };
    answer = ({ url }) =>
      url.searchParams.get('after') === null
        ? {
            body: { items: people(2) },
            headers: { link: '<https://hr.example.test/api/people?after=2>; rel="next"' },
          }
        : { body: { items: people(1, 3) } };
    const records = await collect(httpJsonSourceConnector.read(config(doc)));
    expect(records).toHaveLength(3);
  });

  it('refuses a next page on another host, and sends the credential nowhere else', async () => {
    const doc = document();
    doc.people.list.paging = { style: 'link' };
    answer = () => ({
      body: { items: people(1) },
      headers: { link: '<https://elsewhere.example.test/people?after=1>; rel="next"' },
    });
    await expect(collect(httpJsonSourceConnector.read(config(doc)))).rejects.toThrow(/elsewhere\.example\.test/);
    expect(seen).toHaveLength(1);
  });

  it('sends a POST list with its body on every page', async () => {
    const doc = document();
    doc.people.list = {
      method: 'POST',
      path: '/reports',
      body: { fields: ['id'] },
      itemsAt: 'items',
      paging: { style: 'page', pageSize: 1 },
    };
    answer = ({ url }) => ({ body: { items: url.searchParams.get('page') === '1' ? people(1) : [] } });
    await collect(httpJsonSourceConnector.read(config(doc)));
    expect(seen.map((request) => [request.method, request.body])).toEqual([
      ['POST', '{"fields":["id"]}'],
      ['POST', '{"fields":["id"]}'],
    ]);
  });

  it('throws when a later page fails, and returns no partial list as a whole one', async () => {
    const doc = document();
    doc.people.list.paging = { style: 'page', pageSize: 2 };
    answer = ({ url }) =>
      url.searchParams.get('page') === '1' ? { body: { items: people(2) } } : { status: 500, body: { error: 'down' } };
    const read: PersonSnapshotRecord[] = [];
    const failure = await (async () => {
      for await (const record of httpJsonSourceConnector.read(config(doc))) read.push(record);
    })().catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('/people: the source answered HTTP 500');
    // Four attempts at page 2: a read is retried before it fails.
    expect(seen).toHaveLength(5);
  });

  it('waits out a throttled page and carries on', async () => {
    let throttled = 1;
    answer = () => {
      if (throttled > 0) {
        throttled -= 1;
        return { status: 429, body: null, headers: { 'retry-after': '2' } };
      }
      return { body: { items: people(1) } };
    };
    expect(await collect(httpJsonSourceConnector.read(config()))).toHaveLength(1);
    expect(readRetry.sleep).toHaveBeenCalledWith(2000);
  });

  it('throws at the record ceiling', async () => {
    answer = () => ({ body: { items: people(3) } });
    await expect(collect(httpJsonSourceConnector.read(config(document(), { maxRecords: 2 })))).rejects.toThrow(
      "Source has more than this source's limit of 2 records.",
    );
  });

  it('throws when the response has no list where the document says', async () => {
    answer = () => ({ body: { people: [] } });
    await expect(collect(httpJsonSourceConnector.read(config()))).rejects.toThrow('/people has no array at "items"');
  });

  it('refuses a document with a placeholder left in it, before any request', async () => {
    const doc = document({ baseUrl: 'https://{companyDomain}.example.test/api' });
    const result = await httpJsonSourceConnector.test(config(doc));
    expect(result).toEqual({
      ok: false,
      message: 'Source document still contains the placeholder {companyDomain}. Replace it.',
    });
    await expect(collect(httpJsonSourceConnector.read(config(doc)))).rejects.toThrow(/placeholder/);
    expect(seen).toHaveLength(0);
  });
});

describe('test connection', () => {
  it('reports the columns and which of them held no value', async () => {
    answer = () => ({ body: { items: people(3) } });
    const result = await httpJsonSourceConnector.test(config());
    expect(result).toEqual({
      ok: true,
      message: 'Read 3 records. No value in: endDate.',
      columns: ['employeeId', 'firstName', 'startDate', 'endDate', 'department'],
      recordsSampled: 3,
    });
  });

  it('stops after a sample and does not walk every page', async () => {
    const doc = document();
    doc.people.list.paging = { style: 'page', pageSize: 25 };
    answer = ({ url }) => ({ body: { items: people(25, (Number(url.searchParams.get('page')) - 1) * 25 + 1) } });
    const result = await httpJsonSourceConnector.test(config(doc));
    expect(result.recordsSampled).toBe(25);
    expect(seen).toHaveLength(1);
  });

  it('says so when the source returns nobody', async () => {
    const result = await httpJsonSourceConnector.test(config());
    expect(result).toMatchObject({ ok: true, message: 'Connected. The source returned no records.', recordsSampled: 0 });
    expect(result.columns).toHaveLength(5);
  });

  it('reports a refused credential without the credential', async () => {
    answer = () => ({ status: 401, body: { message: `token ${SECRET} is not valid` } });
    const doc = document({ failures: { error: { messageAt: 'message' } } });
    const result = await httpJsonSourceConnector.test(config(doc));
    expect(result.ok).toBe(false);
    expect(result.message).toBe('/people: the source answered HTTP 401: token [redacted] is not valid');
  });
});

describe('the credential', () => {
  const echo = (): Answer => {
    const last = seen[seen.length - 1] as Seen;
    return {
      status: 400,
      body: { message: `bad request ${last.url.href} ${JSON.stringify(last.headers)}` },
    };
  };

  const auths: PersonSourceDocument['auth'][] = [
    { type: 'bearer' },
    { type: 'basic', username: 'svc-syntra' },
    { type: 'basic', credentialAs: 'username' },
    { type: 'header', header: 'X-Api-Key', prefix: 'Token ' },
    { type: 'query', param: 'api_key' },
  ];

  it.each(auths)('is not in a failure the API echoes its request into ($type)', async (auth) => {
    answer = echo;
    const doc = document({ auth, failures: { error: { messageAt: 'message' } } });
    const cfg = config(doc);
    const result = await httpJsonSourceConnector.test(cfg);
    const failure = await collect(httpJsonSourceConnector.read(cfg)).catch((cause: unknown) => cause);

    // The request did carry it, so the echo was a real test.
    const sent = `${seen[0]?.url.href} ${JSON.stringify(seen[0]?.headers)}`;
    const basic = Buffer.from(auth.type === 'basic' && auth.credentialAs === 'username' ? `${SECRET}:x` : `svc-syntra:${SECRET}`).toString('base64');
    expect(sent.includes(SECRET) || sent.includes(basic)).toBe(true);

    for (const message of [result.message, (failure as Error).message]) {
      expect(message).toMatch(/the source answered HTTP 400/);
      expect(message).not.toContain(SECRET);
      expect(message).not.toContain(encodeURIComponent(SECRET));
      expect(message).not.toContain(basic);
    }
  });

  it('sends an API key as the Basic user name when the document says so', async () => {
    answer = () => ({ body: { items: [] } });
    await httpJsonSourceConnector.test(config(document({ auth: { type: 'basic', credentialAs: 'username' } })));
    expect(seen[0]?.headers.authorization).toBe(`Basic ${Buffer.from(`${SECRET}:x`).toString('base64')}`);
  });

  it('is redacted in every spelling a message could carry', () => {
    const cfg = config(document({ auth: { type: 'basic', username: 'svc' } }));
    const basic = Buffer.from(`svc:${SECRET}`).toString('base64');
    expect(redactSourceCredential(`a ${SECRET} b ${basic}`, cfg)).toBe('a [redacted] b [redacted]');
    const odd = { ...cfg, credential: 'p@ss word/1' };
    expect(redactSourceCredential('?key=p%40ss%20word%2F1', odd)).toBe('?key=[redacted]');
  });
});

describe('the person source document schema', () => {
  it('refuses unknown keys, a path with "..", and a document with no columns', () => {
    expect(personSourceDocument.safeParse({ ...document(), script: 'x' }).success).toBe(false);
    const dotted = document();
    dotted.people.list.path = '/../admin';
    expect(personSourceDocument.safeParse(dotted).success).toBe(false);
    const empty = document();
    empty.people.columns = {};
    expect(personSourceDocument.safeParse(empty).success).toBe(false);
  });

  it('refuses a column path that reads a prototype', () => {
    const doc = document();
    doc.people.columns = { x: '__proto__.polluted' };
    expect(personSourceDocument.safeParse(doc).success).toBe(false);
  });

  it('wants a user name for Basic unless the credential is the user name', () => {
    expect(personSourceDocument.safeParse(document({ auth: { type: 'basic' } })).success).toBe(false);
    expect(personSourceDocument.safeParse(document({ auth: { type: 'basic', username: 'a', credentialAs: 'username' } })).success).toBe(false);
    expect(personSourceDocument.safeParse(document({ auth: { type: 'basic', credentialAs: 'username' } })).success).toBe(true);
    expect(personSourceDocument.safeParse(document({ auth: { type: 'basic', username: 'a' } })).success).toBe(true);
  });

  it('refuses a target placeholder in the list request, which nothing would fill', () => {
    const doc = document();
    doc.people.list = { ...doc.people.list, query: { department: '{{lookup.department}}' } };
    const result = personSourceDocument.safeParse(doc);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe('A person source list takes no {{placeholders}}');
  });

  it('has no place to write a credential', () => {
    const withSecret = { ...document(), credential: SECRET };
    expect(personSourceDocument.safeParse(withSecret).success).toBe(false);
  });
});
