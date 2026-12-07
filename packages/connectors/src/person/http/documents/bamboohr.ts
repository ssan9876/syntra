import type { PersonSourceDocument } from '../document.js';

/**
 * BambooHR employees, read as one custom report.
 *
 * Written from BambooHR's public API reference and checked against an
 * in-memory BambooHR (`testing/fake-bamboohr.ts`), never against BambooHR
 * itself.
 *
 * `{companyDomain}` in `baseUrl` is the subdomain of the BambooHR account:
 * `acme` for `acme.bamboohr.com`.
 *
 * **Credential:** an API key. BambooHR takes it as the HTTP Basic user name
 * with any password, which is what `credentialAs: "username"` sends. The key
 * reads what the user who made it may read, so make it as a user who can see
 * every employee and each field named below.
 *
 * **One request, no paging.** `POST /reports/custom?format=JSON` answers
 * with every employee and the fields the body asks for. Each value is text;
 * a field the key may not read comes back empty.
 *
 * **An unset date is `0000-00-00`**, read as empty through `emptyValues`.
 *
 * **Leavers stay in the report** with a `terminationDate`, so map it to the
 * contract end date.
 *
 * **Two addresses.** BambooHR's reference uses both
 * `https://{companyDomain}.bamboohr.com/api/v1` and the older
 * `https://api.bamboohr.com/api/gateway.php/{companyDomain}/v1`.
 *
 * **Custom reports are to be replaced** by BambooHR's datasets API, which
 * BambooHR has announced without a date. This document reads the report.
 *
 * **Throttling is `503` with `Retry-After`**, which is waited out and retried
 * like any other `5xx`.
 */
export const bambooHrSourceDocument: PersonSourceDocument = {
  name: 'BambooHR',
  version: 1,
  notes:
    'Not run against BambooHR: written from its public API reference and tested against an in-memory copy. ' +
    'Replace {companyDomain} with your BambooHR subdomain. The credential is an API key of a user who can see every employee. ' +
    'If the address is refused, try https://api.bamboohr.com/api/gateway.php/{companyDomain}/v1. ' +
    'BambooHR has announced that custom reports will be replaced by datasets. ' +
    'Check the first import run before applying it.',
  baseUrl: 'https://{companyDomain}.bamboohr.com/api/v1',
  auth: { type: 'basic', credentialAs: 'username' },
  headers: { 'User-Agent': 'Syntra-HR-Import/1' },
  people: {
    list: {
      method: 'POST',
      path: '/reports/custom',
      query: { format: 'JSON' },
      body: {
        title: 'Syntra import',
        fields: [
          'employeeNumber',
          'firstName',
          'lastName',
          'preferredName',
          'workEmail',
          'homeEmail',
          'hireDate',
          'terminationDate',
          'jobTitle',
          'department',
          'division',
          'location',
          'supervisorEId',
          'status',
        ],
      },
      itemsAt: 'employees',
      paging: { style: 'none' },
    },
    columns: {
      employeeId: 'id',
      employeeNumber: 'employeeNumber',
      firstName: 'firstName',
      lastName: 'lastName',
      preferredName: 'preferredName',
      workEmail: 'workEmail',
      homeEmail: 'homeEmail',
      hireDate: { at: 'hireDate', as: 'date' },
      terminationDate: { at: 'terminationDate', as: 'date' },
      jobTitle: 'jobTitle',
      department: 'department',
      division: 'division',
      location: 'location',
      managerEmployeeId: 'supervisorEId',
      status: 'status',
    },
    emptyValues: ['0000-00-00'],
  },
};
