import { startRequest } from './update.js';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  getUpdateResponse,
  getUpdateStatusResponse,
  getUpdatePreflightResponse,
  postUpdateResponse,
  postUpdateRollbackResponse,
} from './update.responses.js';

/**
 * The OpenAPI description of the routes in `update.ts`. These act on the
 * DEPLOYMENT, not the tenant: they install or roll back a release of the
 * server itself, on installs that were set up for in-place updates.
 */
export const updateOpenApi = describeAdminRoutes('Deployment updates', {
  'GET /update': { response: getUpdateResponse, summary: 'Check for a newer release and read update progress' },
  'GET /update/status': { response: getUpdateStatusResponse, summary: 'Read the progress of the running or last update' },
  'GET /update/preflight': {
    response: getUpdatePreflightResponse,
    summary: 'Check this install is ready for the newest release',
    description:
      'For the newest release, when it is newer than the one running: every release it installs, with their notes, and `checks` (`release-files`, `releases`, `migrations`, `disk`, `backups`), each `pass`, `info`, `warn` or `fail`. `ready` is false while any check fails. With nothing to update to, `target` is null and `checks` empty.',
  },
  'POST /update': {
    response: postUpdateResponse,
    summary: 'Start updating the deployment to a newer release',
    description:
      'Accepted, not finished: the updater runs outside this process and restarts the server, so poll `GET /api/admin/update/status`. Refused with `409 update-in-progress` while an update runs, `409 updates-not-configured` without release configuration, and `422 not-newer` for a version that is not newer.',
    body: startRequest,
    status: 202,
  },
  'POST /update/rollback': {
    summary: 'Roll the deployment back to the previous release',
    description:
      'Accepted, not finished; poll `GET /api/admin/update/status`. Refused with `409 update-in-progress` while an update runs.',
    status: 202,
    response: postUpdateRollbackResponse,
  },
});
