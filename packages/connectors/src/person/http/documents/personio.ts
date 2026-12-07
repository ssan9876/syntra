import type { PersonSourceDocument } from '../document.js';

/**
 * Personio employees, through the v1 employees endpoint.
 *
 * Written from Personio's public API reference and checked against an
 * in-memory Personio (`testing/fake-personio.ts`), never against Personio
 * itself. Two things in it are from memory of that reference and are the
 * first to check if Test connection fails:
 *
 * - The token comes from `POST /v2/auth/token` (OAuth 2.0 client credentials)
 *   and is sent to the v1 employees endpoint. Personio's reference says a v2
 *   token is accepted by v1 endpoints.
 * - The list states its size at `metadata.total_elements`.
 *
 * `{clientId}` in `auth` is the client ID of the API credential made under
 * Settings → Integrations → API credentials.
 *
 * **Credential:** that API credential's client secret. It needs read access
 * to employees, and every attribute named in `columns` has to be ticked as
 * readable on it: Personio leaves out an attribute the credential may not
 * read, and the column is then empty.
 *
 * **Every value is wrapped**: `attributes.first_name.value`. Department,
 * office and supervisor are objects of their own one level further down.
 *
 * **Dates carry a time and an offset** (`2024-03-01T00:00:00+01:00`). `date`
 * keeps the date as written.
 *
 * **Paging** is `limit` (at most 100; more answers `422`) and `offset`,
 * counted in records. Some reports in Personio's developer forum describe
 * `offset` acting as a page number; the API reference counts records.
 *
 * **Leavers stay in the list** with a `termination_date`, so map it to the
 * contract end date.
 *
 * Cost centres are a list; only the first is read.
 */
export const personioSourceDocument: PersonSourceDocument = {
  name: 'Personio',
  version: 1,
  notes:
    'Not run against Personio: written from its public API reference and tested against an in-memory copy. ' +
    'Replace {clientId} with the client ID of a Personio API credential; the credential here is its client secret. ' +
    'Give that API credential read access to employees and to each attribute you map. ' +
    'The token comes from the v2 token endpoint and is sent to the v1 employee list; check that first if Test connection fails. ' +
    'Check the first import run before applying it.',
  baseUrl: 'https://api.personio.de/v1',
  auth: {
    type: 'oauth2',
    tokenUrl: 'https://api.personio.de/v2/auth/token',
    clientId: '{clientId}',
    clientAuth: 'body',
  },
  headers: { 'User-Agent': 'Syntra-HR-Import/1' },
  failures: {
    unauthorized: [401, 403],
    notFound: [404],
    conflict: [409],
    throttled: [429],
    error: { messageAt: 'error.message' },
  },
  people: {
    list: {
      path: '/company/employees',
      itemsAt: 'data',
      paging: {
        style: 'offset',
        limitParam: 'limit',
        offsetParam: 'offset',
        pageSize: 100,
        totalAt: 'metadata.total_elements',
      },
    },
    columns: {
      employeeId: 'attributes.id.value',
      firstName: 'attributes.first_name.value',
      lastName: 'attributes.last_name.value',
      preferredName: 'attributes.preferred_name.value',
      email: 'attributes.email.value',
      status: 'attributes.status.value',
      position: 'attributes.position.value',
      employmentType: 'attributes.employment_type.value',
      weeklyWorkingHours: 'attributes.weekly_working_hours.value',
      hireDate: { at: 'attributes.hire_date.value', as: 'date' },
      terminationDate: { at: 'attributes.termination_date.value', as: 'date' },
      contractEndDate: { at: 'attributes.contract_end_date.value', as: 'date' },
      department: 'attributes.department.value.attributes.name',
      team: 'attributes.team.value.attributes.name',
      office: 'attributes.office.value.attributes.name',
      subcompany: 'attributes.subcompany.value.attributes.name',
      costCentre: 'attributes.cost_centers.value.0.attributes.name',
      supervisorEmployeeId: 'attributes.supervisor.value.attributes.id.value',
    },
  },
};
