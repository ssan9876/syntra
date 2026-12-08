import { pagingQuery, sourceIdQuery } from './list-query.js';
import { applyRunRequest, cancelRunRequest, idParam } from '@syntra/contracts';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  getSyncRunsResponse,
  getSyncRunsByIdResponse,
  postSyncRunsByIdApplyResponse,
  postSyncRunsByIdCancelResponse,
} from './sync-runs.responses.js';

/** The OpenAPI description of the routes in `sync-runs.ts`. See openapi/describe.ts. */
export const syncRunsOpenApi = describeAdminRoutes('Directory sync runs', {
  'GET /sync-runs': { response: getSyncRunsResponse, summary: 'List directory sync runs, optionally for one source', query: sourceIdQuery },
  'GET /sync-runs/:id': {
    response: getSyncRunsByIdResponse,
    summary: 'Read a sync run and a page of its changes',
    description:
      'Changes are paged with `page` and `pageSize` (default 50, at most 200), ordered by change type. `changeTotal` counts every change of the run and `proposedTotal` those still proposed.',
    params: idParam,
    query: pagingQuery,
  },
  'POST /sync-runs/:id/apply': {
    response: postSyncRunsByIdApplyResponse,
    summary: 'Apply the proposed changes of a sync run',
    description:
      'Applies every proposed change, only those named in `only`, or all but those named in `except`. A run whose change volume tripped the safety threshold answers 409 `run-blocked` until it is applied again with `confirm: true`.',
    body: applyRunRequest,
    params: idParam,
  },
  'POST /sync-runs/:id/cancel': {
    response: postSyncRunsByIdCancelResponse,
    summary: 'Cancel a sync run',
    description:
      'A queued or review-pending run is cancelled at once. A run that is reading or applying is asked to stop and does so at its next checkpoint, between changes and never inside one, so the answer may be `requested`. A finished run answers 409 `run-not-cancellable`.',
    body: cancelRunRequest,
    params: idParam,
  },
  'POST /sync-changes/:id/skip': {
    summary: 'Skip one proposed change of a sync run',
    description: 'Only a change still `proposed` can be skipped; anything else answers 409.',
    params: idParam,
    status: 204,
  },
});
