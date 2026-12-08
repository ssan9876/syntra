import {
  idParam,
  reportOptionsQuery,
  reportRequest,
  reportScheduleBody,
  reportSettingsBody,
} from '@syntra/contracts';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  getReportsResponse,
  getReportsOptionsResponse,
  postReportsRunResponse,
  postReportsDownloadResponse,
  getReportsResultsByIdResponse,
  getReportsSchedulesResponse,
  postReportsSchedulesResponse,
  putReportsSchedulesByIdResponse,
  putReportsSettingsResponse,
} from './reports.responses.js';

/**
 * The OpenAPI description of the routes in `reports.ts`. See
 * openapi/describe.ts.
 *
 * No route-level permission guard, as for exports: what a report needs
 * depends on WHICH report -- `govern.read` (and its org-unit scope) for the
 * Govern reports, `audit.read` for sign-in failures; a copy (CSV or a
 * schedule) of a Govern report needs `govern.export` as well.
 */
export const reportsOpenApi = describeAdminRoutes('Reports', {
  'GET /reports': {
    response: getReportsResponse,
    summary: 'List the built-in reports',
    description:
      'Each report with its columns and whether the caller may read it and take a copy of it; the tenant time zone schedules run in; the row limit per run and the schedule limit per tenant.',
  },
  'GET /reports/options': {
    response: getReportsOptionsResponse,
    summary: 'Choices for report parameters and schedule recipients',
    description:
      '`systems`, `resources` (of `systemId`, from the latest snapshot) and `campaigns` need `govern.read`. `accounts` lists active accounts by login and name, for whoever may schedule some report.',
    query: reportOptionsQuery,
  },
  'POST /reports/run': {
    response: postReportsRunResponse,
    summary: 'Run a report now',
    description:
      'Runs the report under the caller\'s authority and scope and returns at most the row limit of rows, with `truncated` when more matched. Audited as `report.run`.',
    body: reportRequest,
  },
  'POST /reports/download': {
    response: postReportsDownloadResponse,
    summary: 'Request a report as CSV',
    description:
      'Answers 202 with a queued `report` export: generated in the background under the caller\'s authority, watermarked, sealed at rest, expiring after 24 hours and downloadable only by the caller from `GET /exports/:id/download`. CSV cells that start with `=`, `+`, `-`, `@`, a tab or a carriage return are neutralised.',
    body: reportRequest,
    status: 202,
  },
  'GET /reports/results/:id': {
    response: getReportsResultsByIdResponse,
    summary: 'Open a delivered report result',
    description:
      'The caller\'s own `report` export, with whether their access still allows it. Audited as `report.open`.',
    params: idParam,
  },
  'GET /reports/schedules': {
    response: getReportsSchedulesResponse,
    summary: 'List report schedules',
    description: 'Every schedule of a report the caller may read.',
  },
  'POST /reports/schedules': {
    response: postReportsSchedulesResponse,
    summary: 'Create a report schedule',
    description:
      'The caller becomes the owner and must be able to export the report; every recipient must be an active account that can too. At most 25 schedules per tenant.',
    body: reportScheduleBody,
    status: 201,
  },
  'PUT /reports/schedules/:id': {
    response: putReportsSchedulesByIdResponse,
    summary: 'Change a report schedule',
    description: 'The caller becomes the owner. Saving clears a suspension and every stopped recipient.',
    params: idParam,
    body: reportScheduleBody,
  },
  'DELETE /reports/schedules/:id': {
    summary: 'Delete a report schedule',
    params: idParam,
    status: 204,
  },
  'PUT /reports/settings': {
    response: putReportsSettingsResponse,
    summary: 'Set the time zone report schedules run in',
    description: 'Needs `tenant.manage`. Moves every schedule\'s next run onto the new zone.',
    body: reportSettingsBody,
  },
});
