import { downloadRequest, restoreRequest, scheduleRequest } from './backups.js';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  getBackupsResponse,
  putBackupsScheduleResponse,
  postBackupsResponse,
  getBackupsJobsByIdResponse,
  postBackupsByNameVerifyResponse,
  postBackupsUploadResponse,
  postBackupsByNameRestoreResponse,
  postBackupsOffsiteTestResponse,
} from './backups.responses.js';

/**
 * The OpenAPI description of the routes in `backups.ts`. They act on the
 * DEPLOYMENT: a backup holds every tenant, and a restore replaces every tenant.
 */
export const backupsOpenApi = describeAdminRoutes('Backups', {
  'GET /backups': {
    response: getBackupsResponse,
    summary: 'List restore points and the backup service status',
    description:
      '`configured` is false when BACKUP_AGENT_URL is not set. Each backup carries `key` (`match`, `mismatch`, `unknown`) against the running master key and `versionCheck` (`ok`, `newer`, `unknown`).',
  },
  'PUT /backups/schedule': {
    response: putBackupsScheduleResponse,
    summary: 'Set how often restore points are taken',
    description:
      'Hours between restore points, taken on the hour in UTC: 0 (off), 1, 2, 3, 4, 6, 8, 12 or 24. Replaces BACKUP_INTERVAL_HOURS from then on. Recorded as `deployment.backup_schedule_changed`.',
    body: scheduleRequest,
  },
  'POST /backups': {
    response: postBackupsResponse,
    summary: 'Take a backup now',
    description: 'Accepted, not finished; poll `GET /api/admin/backups/jobs/{id}`. `409 backup-busy` while another backup or restore runs.',
    status: 202,
  },
  'GET /backups/jobs/:id': { response: getBackupsJobsByIdResponse, summary: 'Read a backup, restore or restore-test job' },
  'POST /backups/:name/verify': {
    response: postBackupsByNameVerifyResponse,
    summary: 'Test that a backup restores',
    description:
      'Accepted, not finished. Restores the backup into a scratch database, counts its tables and rows, and drops it; the live database is not touched. A pass is recorded on the backup as `verifiedAt`.',
    status: 202,
  },
  'POST /backups/offsite/test': {
    summary: 'Check the off-site bucket',
    description:
      'Writes and deletes a small object in BACKUP_S3_BUCKET. `422 backup-refused` with what the bucket answered when it fails, or when no bucket is configured.',
    response: postBackupsOffsiteTestResponse,
  },
  'DELETE /backups/:name': { summary: 'Delete a backup', status: 204 },
  'POST /backups/:name/download': {
    summary: 'Download a backup, encrypted under a passphrase',
    description:
      'The body is the backup file: the manifest and the `pg_dump` archive, encrypted with AES-256-GCM under a key derived from the passphrase with scrypt. The same passphrase is needed to upload it. Recorded as `deployment.backup_downloaded`.',
    body: downloadRequest,
    produces: 'application/octet-stream',
  },
  'POST /backups/upload': {
    response: postBackupsUploadResponse,
    summary: 'Upload a backup file',
    description:
      'Send the file as `application/octet-stream` with the passphrase in `X-Backup-Passphrase`. Stored as an uploaded restore point; `422 backup-wrong-passphrase`, `backup-incomplete` or `backup-damaged` when it cannot be read.',
    status: 201,
  },
  'POST /backups/:name/restore': {
    response: postBackupsByNameRestoreResponse,
    summary: 'Restore a backup over the whole installation',
    description:
      'Accepted, not finished. A backup of the current state is taken first; the API restarts twice and comes back held until somebody resumes it. `422 key-mismatch` for a backup taken under a different master key, `422 backup-newer` for one from a newer release.',
    body: restoreRequest,
    status: 202,
  },
});
