import type { FakeHrRequest, FakeHrResponse } from './fake-bamboohr.js';

/**
 * An in-memory Personio API for authentication and the v1 employee list,
 * answering the way Personio's public API reference describes:
 *
 * - `POST /v2/auth/token`, form-encoded `client_id`, `client_secret` and
 *   `grant_type=client_credentials`, answers `{access_token, token_type,
 *   expires_in, scope}`.
 * - `GET /v1/company/employees?limit=&offset=` with `Authorization: Bearer`
 *   answers `{success, metadata: {total_elements, current_page, total_pages},
 *   offset, limit, data}`. `limit` is at most 100 (more answers `422`), 50
 *   when left out, and `offset` counts records.
 * - Each employee is `{type: "Employee", attributes: {...}}` and each
 *   attribute `{label, value, type, universal_id}`. Department, office and
 *   supervisor values are objects with `attributes` of their own; an unset one
 *   is `null`. Dates are ISO 8601 with a time and an offset.
 * - An attribute the API credential may not read is left out of every
 *   employee.
 * - A refusal is `{success: false, error: {code, message}}`; a throttled
 *   request is `429`.
 *
 * Written from the reference, not from a recording of the real service: the
 * wording of error messages and the body of a refused token request are
 * approximations. A pure request → response function, like `FakeMattermost`.
 */
export interface FakePersonioEmployee {
  id: number;
  first_name: string;
  last_name: string;
  preferred_name: string | null;
  email: string;
  status: string;
  position: string | null;
  employment_type: string | null;
  weekly_working_hours: string | null;
  /** `YYYY-MM-DD`; served with a time and an offset. */
  hire_date: string | null;
  termination_date: string | null;
  contract_end_date: string | null;
  department: string | null;
  team: string | null;
  office: string | null;
  subcompany: string | null;
  cost_centers: string[];
  supervisor_id: number | null;
}

const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 50;

const attribute = (label: string, value: unknown, type: string, universalId: string | null = null) => ({
  label,
  value,
  type,
  universal_id: universalId,
});

const named = (type: string, id: number, name: string | null) =>
  name === null ? null : { type, attributes: { id, name } };

const date = (value: string | null) => (value === null ? null : `${value}T00:00:00+01:00`);

const refusal = (status: number, message: string): FakeHrResponse => ({
  status,
  body: { success: false, error: { code: status, message } },
});

export class FakePersonio {
  readonly employees = new Map<number, FakePersonioEmployee>();
  readonly requests: FakeHrRequest[] = [];
  /** Attributes the API credential may not read, by key (`department`). */
  readonly hidden = new Set<string>();
  /** How many times a token was issued. */
  tokensIssued = 0;
  /** The next N employee requests are answered `429` with `Retry-After: 1`. */
  throttleNext = 0;
  private readonly tokens = new Set<string>();
  private nextId = 1000;

  constructor(
    readonly clientId = 'papi-11111111-2222-3333-4444-555555555555',
    readonly clientSecret = 'papi-personio-client-secret-0123456789',
  ) {}

  seedEmployee(fields: Partial<FakePersonioEmployee> = {}): FakePersonioEmployee {
    const id = fields.id ?? this.nextId++;
    const employee: FakePersonioEmployee = {
      first_name: 'Jane',
      last_name: 'Doe',
      preferred_name: null,
      email: `employee${id}@example.test`,
      status: 'active',
      position: 'Engineer',
      employment_type: 'internal',
      weekly_working_hours: '40',
      hire_date: '2020-01-06',
      termination_date: null,
      contract_end_date: null,
      department: 'Engineering',
      team: null,
      office: 'Amsterdam',
      subcompany: null,
      cost_centers: [],
      supervisor_id: null,
      ...fields,
      id,
    };
    this.employees.set(id, employee);
    return employee;
  }

  private render(employee: FakePersonioEmployee): unknown {
    const attributes: Record<string, unknown> = {
      id: attribute('ID', employee.id, 'integer', 'id'),
      first_name: attribute('First name', employee.first_name, 'standard', 'first_name'),
      last_name: attribute('Last name', employee.last_name, 'standard', 'last_name'),
      preferred_name: attribute('Preferred name', employee.preferred_name, 'standard', 'preferred_name'),
      email: attribute('Email', employee.email, 'standard', 'email'),
      status: attribute('Status', employee.status, 'standard', 'status'),
      position: attribute('Position', employee.position, 'standard', 'position'),
      employment_type: attribute('Employment type', employee.employment_type, 'standard', 'employment_type'),
      weekly_working_hours: attribute('Weekly hours', employee.weekly_working_hours, 'standard', 'weekly_working_hours'),
      hire_date: attribute('Hire date', date(employee.hire_date), 'date', 'hire_date'),
      termination_date: attribute('Termination date', date(employee.termination_date), 'date', 'termination_date'),
      contract_end_date: attribute('Contract end date', date(employee.contract_end_date), 'date', 'contract_end_date'),
      department: attribute('Department', named('Department', 1, employee.department), 'standard', 'department'),
      team: attribute('Team', named('Team', 2, employee.team), 'standard', 'team'),
      office: attribute('Office', named('Office', 3, employee.office), 'standard', 'office'),
      subcompany: attribute('Subcompany', named('Subcompany', 4, employee.subcompany), 'standard', 'subcompany'),
      cost_centers: attribute(
        'Cost center',
        employee.cost_centers.map((name, index) => ({
          type: 'CostCenter',
          attributes: { id: index + 1, name, percentage: 100 / employee.cost_centers.length },
        })),
        'standard',
        'cost_centers',
      ),
      supervisor: attribute(
        'Supervisor',
        employee.supervisor_id === null
          ? null
          : { type: 'Employee', attributes: { id: attribute('ID', employee.supervisor_id, 'integer', 'id') } },
        'standard',
        'supervisor',
      ),
    };
    for (const key of this.hidden) delete attributes[key];
    return { type: 'Employee', attributes };
  }

  handle(request: FakeHrRequest): FakeHrResponse {
    this.requests.push(request);
    const url = new URL(request.url);
    if (url.hostname !== 'api.personio.de') return { status: 404, body: null };

    if (request.method === 'POST' && url.pathname === '/v2/auth/token') {
      const form = new URLSearchParams(request.body ?? '');
      if (
        form.get('grant_type') !== 'client_credentials' ||
        form.get('client_id') !== this.clientId ||
        form.get('client_secret') !== this.clientSecret
      ) {
        return { status: 401, body: { error: 'invalid_client' } };
      }
      this.tokensIssued += 1;
      const token = `personio-access-token-${this.tokensIssued}`;
      this.tokens.add(token);
      return {
        status: 200,
        body: { access_token: token, token_type: 'Bearer', expires_in: 86_400, scope: 'personio:persons:read' },
      };
    }

    if (request.method === 'GET' && url.pathname === '/v1/company/employees') {
      const header = request.headers.authorization ?? '';
      if (!header.startsWith('Bearer ') || !this.tokens.has(header.slice(7))) {
        return refusal(401, 'Unauthorized');
      }
      if (this.throttleNext > 0) {
        this.throttleNext -= 1;
        return { ...refusal(429, 'Too many requests'), headers: { 'retry-after': '1' } };
      }
      const limit = Math.max(Number(url.searchParams.get('limit') ?? DEFAULT_LIMIT) || DEFAULT_LIMIT, 1);
      if (limit > MAX_LIMIT) return refusal(422, `The limit must be at most ${MAX_LIMIT}.`);
      const offset = Math.max(Number(url.searchParams.get('offset') ?? 0) || 0, 0);
      const all = [...this.employees.values()];
      return {
        status: 200,
        body: {
          success: true,
          metadata: {
            total_elements: all.length,
            current_page: Math.floor(offset / limit),
            total_pages: Math.ceil(all.length / limit),
          },
          offset,
          limit,
          data: all.slice(offset, offset + limit).map((employee) => this.render(employee)),
        },
      };
    }

    return refusal(404, 'Not found');
  }
}
