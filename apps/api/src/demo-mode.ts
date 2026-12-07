import type { FastifyInstance } from 'fastify';
import { ProblemError } from './plugins/problem-json.js';

/**
 * The console and API actions demo mode (`SYNTRA_DEMO=1`) refuses.
 *
 * Every visitor to a public demo signs in as an administrator. These are the
 * actions that reach past the demo tenant -- the host, its backups, its
 * release channel -- or mint something a visitor could carry away and use
 * later. Reads stay open: every route here is a write, and every GET beside
 * it still answers.
 *
 * Matched on the route TEMPLATE Fastify registered (`routeOptions.url`), not
 * the path a client sent, so `/api/admin/backups/x/restore` and
 * `/api/admin/backups/y/restore` are one rule. `demo-mode.test.ts` checks every
 * template here against the application's route table, so a renamed route
 * fails a test instead of quietly reopening.
 */
export type DemoRefusedAction = 'break_glass' | 'update' | 'backup' | 'credential' | 'api_token';

export const DEMO_REFUSED_ROUTES: Readonly<Record<string, DemoRefusedAction>> = {
  // Break-glass: settings, accounts, activation and its approvals.
  'POST /api/auth/break-glass/activate': 'break_glass',
  'PUT /api/admin/break-glass/settings': 'break_glass',
  'POST /api/admin/break-glass/accounts': 'break_glass',
  'POST /api/admin/break-glass/accounts/:userId/rotate': 'break_glass',
  'DELETE /api/admin/break-glass/accounts/:userId': 'break_glass',
  'POST /api/admin/break-glass/activations/:id/approve': 'break_glass',
  'POST /api/admin/break-glass/activations/:id/end': 'break_glass',
  'POST /api/admin/break-glass/activations/:id/review': 'break_glass',

  // Updates installed from the console.
  'POST /api/admin/update': 'update',
  'POST /api/admin/update/rollback': 'update',

  // Backups and restores.
  'PUT /api/admin/backups/schedule': 'backup',
  'POST /api/admin/backups': 'backup',
  'POST /api/admin/backups/:name/verify': 'backup',
  'POST /api/admin/backups/offsite/test': 'backup',
  'DELETE /api/admin/backups/:name': 'backup',
  'POST /api/admin/backups/:name/download': 'backup',
  'POST /api/admin/backups/upload': 'backup',
  'POST /api/admin/backups/:name/restore': 'backup',
  'POST /api/admin/restore-hold/resume': 'backup',

  // Credentials: the inventory's metadata, staged rotations, webhook signing secrets.
  'PATCH /api/admin/credentials/:key': 'credential',
  'POST /api/admin/credentials/rotations': 'credential',
  'POST /api/admin/credentials/rotations/:id/verify': 'credential',
  'POST /api/admin/credentials/rotations/:id/cutover': 'credential',
  'POST /api/admin/credentials/rotations/:id/complete': 'credential',
  'POST /api/admin/credentials/rotations/:id/rollback': 'credential',
  'POST /api/admin/credentials/rotations/:id/cancel': 'credential',
  'POST /api/admin/webhooks/:id/secret': 'credential',
  // Slack and Teams credentials: a bot token, a signing secret, a Workflows URL.
  'PUT /api/admin/chat/slack': 'credential',
  'PUT /api/admin/chat/teams': 'credential',

  // API tokens. Revoking one stays allowed.
  'POST /api/admin/users/:id/tokens': 'api_token',
};

/** The detail line, in English. The console shows its own translation, keyed on `action`. */
const DETAIL: Record<DemoRefusedAction, string> = {
  break_glass: 'Break-glass is turned off in this demo.',
  update: 'Updates are turned off in this demo.',
  backup: 'Backups and restores are turned off in this demo.',
  credential: 'Credential changes are turned off in this demo.',
  api_token: 'New API tokens are turned off in this demo.',
};

export function demoRefusal(action: DemoRefusedAction): ProblemError {
  return new ProblemError(403, 'demo-mode', 'Turned off in this demo', DETAIL[action], { action });
}

/**
 * Refuses the routes above, as `403 demo-mode`, before the body is read and
 * before any session or tenant lookup. Registered on the root instance, so it
 * runs for every route registered after it.
 */
export function registerDemoMode(app: FastifyInstance): void {
  app.addHook('onRequest', async (request) => {
    const template = request.routeOptions.url;
    if (template === undefined) return;
    const action = DEMO_REFUSED_ROUTES[`${request.method} ${template}`];
    if (action) throw demoRefusal(action);
  });
}
