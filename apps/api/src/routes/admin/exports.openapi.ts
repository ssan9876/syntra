import { exportListQuery, exportRequestBody, idParam } from '@syntra/contracts';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  getExportsResponse,
  postExportsByIdRevokeResponse,
  postExportsResponse,
  getExportsByIdResponse,
} from './exports.responses.js';

/**
 * The OpenAPI description of the routes in `exports.ts`. See
 * openapi/describe.ts.
 *
 * None of these routes carries a route-level permission guard, so the document
 * lists none: what an export needs depends on its KIND (`audit.read` for the
 * audit log, `govern.read` and `govern.export` for Governance access,
 * `tenant.manage` for a support bundle), and the
 * service checks it at request, at generation and at every download.
 */
export const exportsOpenApi = describeAdminRoutes('Exports', {
  'POST /exports': {
    status: 202,
    summary: 'Request an asynchronous export',
    description:
      'Answers 202 with the queued export. A background job generates the file in bounded batches, watermarks it with the export id, tenant, requester and time, records its SHA-256 and seals it at rest. The requester must hold the permissions of the kind, and a machine token must also hold them in its own scopes. `support_bundle` (needs `tenant.manage`) is a redacted operational bundle -- fingerprints, versions, migration state, job health, connector readiness, recent failures by error class and audit event counts -- for a window of at most seven days (`params.from`/`params.to`, default the last day).',
    body: exportRequestBody,
    response: postExportsResponse,
  },
  'GET /exports': {
    response: getExportsResponse,
    summary: 'List exports',
    description: '`scope=all` lists every administrator\'s exports and needs `tenant.manage`; otherwise your own.',
    query: exportListQuery,
  },
  'GET /exports/:id': {
    summary: 'Read one export\'s status',
    params: idParam,
    response: getExportsByIdResponse,
  },
  'GET /exports/:id/download': {
    summary: 'Download a ready export',
    description:
      'Only the requester, only while it is ready and unexpired, and only while they still hold the permission it was generated under; a changed Governance scope refuses. The digest is re-checked after decryption and returned in a header. Every download is audited.',
    params: idParam,
  },
  'POST /exports/:id/revoke': {
    response: postExportsByIdRevokeResponse,
    summary: 'Revoke an export and erase its file',
    description: 'By the requester, or by an administrator holding `tenant.manage`.',
    params: idParam,
  },
});
