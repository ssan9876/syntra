import { beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetAccessTokens, readRetry } from '../../http/client.js';
import { FakeBambooHr, type FakeHrRequest, type FakeHrResponse } from '../../testing/fake-bamboohr.js';
import { FakePersonio } from '../../testing/fake-personio.js';
import type { PersonSnapshotRecord } from '../types.js';
import { httpJsonSourceConnector } from './connector.js';
import { httpJsonSourceConfigSchema, personSourceDocument, type PersonSourceDocument } from './document.js';
import {
  BUILTIN_PERSON_SOURCE_DOCUMENTS,
  bambooHrSourceDocument,
  personioSourceDocument,
} from './documents/index.js';

let vendor: { handle(request: FakeHrRequest): FakeHrResponse };

vi.mock('../../net/guarded-fetch.js', () => ({
  guardedFetch: () => async (url: string | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const answer = vendor.handle({
      url: String(url),
      method: init?.method ?? 'GET',
      headers,
      body: init?.body === undefined || init.body === null ? undefined : String(init.body),
    });
    const text =
      answer.body === null ? '' : typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body);
    return new Response(text, {
      status: answer.status,
      headers: { 'content-type': 'application/json', ...(answer.headers ?? {}) },
    });
  },
}));

const collect = async (source: AsyncIterable<PersonSnapshotRecord>) => {
  const out: PersonSnapshotRecord[] = [];
  for await (const record of source) out.push(record);
  return out;
};

const config = (document: PersonSourceDocument, credential: string) => ({
  ...httpJsonSourceConfigSchema.parse({ document }),
  credential,
});

let waits: number[];

beforeEach(() => {
  forgetAccessTokens();
  waits = [];
  vi.spyOn(readRetry, 'sleep').mockImplementation(async (ms) => {
    waits.push(ms);
  });
});

describe('the shipped person source documents', () => {
  it('are offered by key and each validates against the schema', () => {
    expect(Object.keys(BUILTIN_PERSON_SOURCE_DOCUMENTS)).toEqual(['bamboohr', 'personio']);
    for (const document of Object.values(BUILTIN_PERSON_SOURCE_DOCUMENTS)) {
      expect(personSourceDocument.safeParse(document).success).toBe(true);
      expect(document.notes).toMatch(/^Not run against /);
    }
  });
});

describe('the BambooHR document', () => {
  let bamboo: FakeBambooHr;
  const document = (over: Partial<PersonSourceDocument> = {}): PersonSourceDocument => ({
    ...bambooHrSourceDocument,
    baseUrl: 'https://acme.bamboohr.com/api/v1',
    ...over,
  });

  beforeEach(() => {
    bamboo = new FakeBambooHr();
    vendor = bamboo;
  });

  it('reads every employee from one custom report', async () => {
    const manager = bamboo.seedEmployee({ id: '40', firstName: 'Ada', lastName: 'Okafor', jobTitle: 'Director' });
    bamboo.seedEmployee({
      id: '41',
      employeeNumber: 'E-041',
      firstName: 'Jane',
      lastName: 'Doe',
      preferredName: 'Janey',
      workEmail: 'jane.doe@example.test',
      hireDate: '2021-09-01',
      department: 'Finance',
      division: 'EMEA',
      location: 'Utrecht',
      supervisorEId: manager.id,
    });

    const records = await collect(httpJsonSourceConnector.read(config(document(), bamboo.apiKey)));
    expect(records).toHaveLength(2);
    expect(records[1]).toEqual({
      externalId: 'record-2',
      fields: {
        employeeId: '41',
        employeeNumber: 'E-041',
        firstName: 'Jane',
        lastName: 'Doe',
        preferredName: 'Janey',
        workEmail: 'jane.doe@example.test',
        homeEmail: '',
        hireDate: '2021-09-01',
        // BambooHR's unset date, read as no end date.
        terminationDate: '',
        jobTitle: 'Engineer',
        department: 'Finance',
        division: 'EMEA',
        location: 'Utrecht',
        managerEmployeeId: '40',
        status: 'Active',
      },
      contracts: [],
    });

    const [request] = bamboo.requests;
    expect(request?.method).toBe('POST');
    expect(request?.url).toBe('https://acme.bamboohr.com/api/v1/reports/custom?format=JSON');
    // The API key is the Basic user name.
    expect(Buffer.from((request?.headers.authorization ?? '').slice(6), 'base64').toString()).toBe(
      `${bamboo.apiKey}:x`,
    );
  });

  it('reads a leaver with their termination date', async () => {
    bamboo.seedEmployee({ id: '7', terminationDate: '2026-06-30', status: 'Inactive' });
    const [record] = await collect(httpJsonSourceConnector.read(config(document(), bamboo.apiKey)));
    expect(record?.fields).toMatchObject({ terminationDate: '2026-06-30', status: 'Inactive' });
  });

  it('works through the gateway address too', async () => {
    bamboo.seedEmployee();
    const gateway = document({ baseUrl: 'https://api.bamboohr.com/api/gateway.php/acme/v1' });
    expect(await collect(httpJsonSourceConnector.read(config(gateway, bamboo.apiKey)))).toHaveLength(1);
  });

  it('tests the connection and reports the columns', async () => {
    bamboo.seedEmployee();
    const result = await httpJsonSourceConnector.test(config(document(), bamboo.apiKey));
    expect(result.ok).toBe(true);
    expect(result.columns).toEqual(Object.keys(bambooHrSourceDocument.people.columns));
    expect(result.message).toBe(
      'Read 1 record. No value in: preferredName, homeEmail, terminationDate, division, managerEmployeeId.',
    );
  });

  it('reports a wrong API key, without the key', async () => {
    bamboo.seedEmployee();
    const wrong = 'not-the-bamboo-key-000000000000';
    const result = await httpJsonSourceConnector.test(config(document(), wrong));
    expect(result).toEqual({ ok: false, message: '/reports/custom: the source answered HTTP 401' });
    expect(bamboo.requests).toHaveLength(1);
  });

  it('waits out a 503 with Retry-After', async () => {
    bamboo.seedEmployee();
    bamboo.throttleNext = 2;
    expect(await collect(httpJsonSourceConnector.read(config(document(), bamboo.apiKey)))).toHaveLength(1);
    expect(waits).toEqual([1000, 1000]);
  });

  it('refuses the shipped document until {companyDomain} is replaced', async () => {
    const result = await httpJsonSourceConnector.test(config(bambooHrSourceDocument, bamboo.apiKey));
    expect(result.message).toBe('Source document still contains the placeholder {companyDomain}. Replace it.');
    expect(bamboo.requests).toHaveLength(0);
  });
});

describe('the Personio document', () => {
  let personio: FakePersonio;
  const document = (over: Partial<PersonSourceDocument> = {}): PersonSourceDocument => ({
    ...personioSourceDocument,
    auth: { ...personioSourceDocument.auth, clientId: personio.clientId } as PersonSourceDocument['auth'],
    ...over,
  });

  beforeEach(() => {
    personio = new FakePersonio();
    vendor = personio;
  });

  it('gets a token with the client secret and reads an employee', async () => {
    personio.seedEmployee({ id: 12, first_name: 'Ada', last_name: 'Okafor' });
    personio.seedEmployee({
      id: 13,
      first_name: 'Jane',
      last_name: 'Doe',
      preferred_name: 'Janey',
      email: 'jane.doe@example.test',
      position: 'Controller',
      hire_date: '2021-09-01',
      contract_end_date: '2027-08-31',
      department: 'Finance',
      team: 'Reporting',
      office: 'Utrecht',
      subcompany: 'Acme BV',
      cost_centers: ['CC-100', 'CC-200'],
      supervisor_id: 12,
    });

    const records = await collect(httpJsonSourceConnector.read(config(document(), personio.clientSecret)));
    expect(records[1]).toEqual({
      externalId: 'record-2',
      fields: {
        employeeId: '13',
        firstName: 'Jane',
        lastName: 'Doe',
        preferredName: 'Janey',
        email: 'jane.doe@example.test',
        status: 'active',
        position: 'Controller',
        employmentType: 'internal',
        weeklyWorkingHours: '40',
        hireDate: '2021-09-01',
        terminationDate: '',
        contractEndDate: '2027-08-31',
        department: 'Finance',
        team: 'Reporting',
        office: 'Utrecht',
        subcompany: 'Acme BV',
        costCentre: 'CC-100',
        supervisorEmployeeId: '12',
      },
      contracts: [],
    });

    const [token, list] = personio.requests;
    expect(token?.url).toBe('https://api.personio.de/v2/auth/token');
    expect(new URLSearchParams(token?.body).get('client_secret')).toBe(personio.clientSecret);
    expect(list?.url).toBe('https://api.personio.de/v1/company/employees?limit=100&offset=0');
    // The secret goes to the token endpoint and nowhere else.
    expect(JSON.stringify(list)).not.toContain(personio.clientSecret);
  });

  it('reads an employee with no department, office or supervisor as empty columns', async () => {
    personio.seedEmployee({ department: null, office: null, supervisor_id: null });
    const [record] = await collect(httpJsonSourceConnector.read(config(document(), personio.clientSecret)));
    expect(record?.readFailure).toBeUndefined();
    expect(record?.fields).toMatchObject({ department: '', office: '', supervisorEmployeeId: '', costCentre: '' });
  });

  it('walks every page of 100 to the stated total, with one token', async () => {
    for (let index = 0; index < 250; index += 1) personio.seedEmployee();
    const records = await collect(httpJsonSourceConnector.read(config(document(), personio.clientSecret)));
    expect(records).toHaveLength(250);
    expect(new Set(records.map((record) => record.fields.employeeId)).size).toBe(250);
    expect(personio.tokensIssued).toBe(1);
    expect(
      personio.requests.slice(1).map((request) => new URL(request.url).searchParams.get('offset')),
    ).toEqual(['0', '100', '200']);
  });

  it('reads an attribute the API credential may not see as an empty column, and says so on test', async () => {
    personio.seedEmployee();
    personio.hidden.add('department');
    const result = await httpJsonSourceConnector.test(config(document(), personio.clientSecret));
    expect(result.ok).toBe(true);
    expect(result.message).toMatch(/^Read 1 record\. No value in: .*\bdepartment\b/);
  });

  it('reports a wrong client secret, without the secret', async () => {
    const wrong = 'wrong-personio-secret-0000000000';
    const result = await httpJsonSourceConnector.test(config(document(), wrong));
    expect(result).toEqual({ ok: false, message: 'the token endpoint answered HTTP 401' });
    await expect(collect(httpJsonSourceConnector.read(config(document(), wrong)))).rejects.toThrow(
      'the token endpoint answered HTTP 401',
    );
  });

  it('waits out a 429 and carries on', async () => {
    personio.seedEmployee();
    personio.throttleNext = 1;
    expect(await collect(httpJsonSourceConnector.read(config(document(), personio.clientSecret)))).toHaveLength(1);
    expect(waits).toEqual([1000]);
  });

  it('refuses the shipped document until {clientId} is replaced', async () => {
    const result = await httpJsonSourceConnector.test(config(personioSourceDocument, personio.clientSecret));
    expect(result.message).toBe('Source document still contains the placeholder {clientId}. Replace it.');
    expect(personio.requests).toHaveLength(0);
  });
});
