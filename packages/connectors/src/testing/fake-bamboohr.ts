/**
 * An in-memory BambooHR API for the custom report and the employee directory,
 * answering the way BambooHR's public API reference describes:
 *
 * - HTTP Basic with the API key as the user name and any password. A wrong
 *   key is `401` with the reason in `X-BambooHR-Error-Message`.
 * - `POST /v1/reports/custom?format=JSON` with `{title, fields}` answers
 *   `{title, fields: [{id, type, name}], employees: [{id, ...}]}`. Every value
 *   is text, `id` is always present, a field with no value is `null`, and an
 *   unset date is `0000-00-00`. Without `format=JSON` the report is XML.
 * - `GET /v1/employees/directory` answers `{fields, employees}`.
 * - A throttled request is `503` with `Retry-After`.
 *
 * Both address forms are served: `https://{company}.bamboohr.com/api/v1/...`
 * and `https://api.bamboohr.com/api/gateway.php/{company}/v1/...`.
 *
 * Written from the reference, not from a recording of the real service. A
 * pure request → response function, like `FakeMattermost`, so a test plugs it
 * into its `guardedFetch` mock or serves it from a local socket.
 */
export interface FakeHrRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** The request body as sent, unparsed. */
  body?: string | undefined;
}

export interface FakeHrResponse {
  status: number;
  /** A string is sent as it is; anything else as JSON. `null` is no body. */
  body: unknown;
  headers?: Record<string, string>;
}

export type FakeBambooEmployee = { id: string } & Record<string, string | null>;

const DATE_FIELDS = new Set(['hireDate', 'terminationDate', 'originalHireDate', 'dateOfBirth']);

const DIRECTORY_FIELDS = [
  'displayName',
  'firstName',
  'lastName',
  'preferredName',
  'jobTitle',
  'workEmail',
  'department',
  'location',
  'division',
  'supervisor',
];

export class FakeBambooHr {
  readonly employees = new Map<string, FakeBambooEmployee>();
  readonly requests: FakeHrRequest[] = [];
  /** The next N requests are answered `503` with `Retry-After: 1`. */
  throttleNext = 0;
  private nextId = 100;

  constructor(
    readonly apiKey = 'bamboo-test-key',
    readonly companyDomain = 'acme',
  ) {}

  seedEmployee(fields: Record<string, string | null> = {}): FakeBambooEmployee {
    const id = fields.id ?? String(this.nextId++);
    const employee: FakeBambooEmployee = {
      employeeNumber: id,
      firstName: 'Jane',
      lastName: 'Doe',
      preferredName: null,
      workEmail: `employee${id}@example.test`,
      homeEmail: null,
      hireDate: '2020-01-06',
      terminationDate: '0000-00-00',
      jobTitle: 'Engineer',
      department: 'Engineering',
      division: null,
      location: 'Amsterdam',
      supervisorEId: null,
      status: 'Active',
      ...fields,
      id,
    };
    this.employees.set(id, employee);
    return employee;
  }

  /** The path under `/v1`, or undefined for an address that is not this company's API. */
  private route(url: URL): string | undefined {
    const direct = `${this.companyDomain}.bamboohr.com`;
    if (url.hostname === direct && url.pathname.startsWith('/api/v1/')) {
      return url.pathname.slice('/api/v1'.length);
    }
    const gateway = `/api/gateway.php/${this.companyDomain}/v1/`;
    if (url.hostname === 'api.bamboohr.com' && url.pathname.startsWith(gateway)) {
      return url.pathname.slice(gateway.length - 1);
    }
    return undefined;
  }

  private authorized(request: FakeHrRequest): boolean {
    const header = request.headers.authorization ?? '';
    if (!header.startsWith('Basic ')) return false;
    const [user] = Buffer.from(header.slice(6), 'base64').toString('utf8').split(':');
    return user === this.apiKey;
  }

  handle(request: FakeHrRequest): FakeHrResponse {
    this.requests.push(request);
    const url = new URL(request.url);
    const path = this.route(url);
    if (path === undefined) return { status: 404, body: null };

    if (this.throttleNext > 0) {
      this.throttleNext -= 1;
      return { status: 503, body: null, headers: { 'retry-after': '1' } };
    }
    if (!this.authorized(request)) {
      return {
        status: 401,
        body: null,
        headers: { 'x-bamboohr-error-message': 'Invalid API key.' },
      };
    }

    if (request.method === 'POST' && path === '/reports/custom') {
      if ((url.searchParams.get('format') ?? '').toUpperCase() !== 'JSON') {
        return { status: 200, body: '<?xml version="1.0"?><report></report>', headers: { 'content-type': 'text/xml' } };
      }
      let wanted: unknown;
      try {
        wanted = (JSON.parse(request.body ?? '') as { fields?: unknown }).fields;
      } catch {
        wanted = undefined;
      }
      if (!Array.isArray(wanted) || wanted.some((field) => typeof field !== 'string')) {
        return { status: 400, body: null, headers: { 'x-bamboohr-error-message': 'Malformed request.' } };
      }
      const fields = wanted as string[];
      return {
        status: 200,
        body: {
          title: 'Report',
          fields: fields.map((id) => ({ id, type: DATE_FIELDS.has(id) ? 'date' : 'text', name: id })),
          employees: [...this.employees.values()].map((employee) => ({
            id: employee.id,
            ...Object.fromEntries(fields.map((field) => [field, employee[field] ?? null])),
          })),
        },
      };
    }

    if (request.method === 'GET' && path === '/employees/directory') {
      return {
        status: 200,
        body: {
          fields: DIRECTORY_FIELDS.map((id) => ({ id, type: 'text', name: id })),
          employees: [...this.employees.values()].map((employee) => ({
            id: employee.id,
            ...Object.fromEntries(DIRECTORY_FIELDS.map((field) => [field, employee[field] ?? null])),
          })),
        },
      };
    }

    return { status: 404, body: null };
  }
}
