import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXIT } from './errors.js';
import { problem, startFakeApi, type FakeApi } from './testing/fake-api.js';
import { TOKEN, syntra, testIo, type TestIo } from './testing/test-io.js';

let api: FakeApi;
let dir: string;
let io: TestIo;

const TARGET = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Acme AD', type: 'activeDirectory', enabled: true, lastSkippedAt: null, lastSkipReason: null };
const RUN_ID = '0e514d5c-1111-4111-8111-111111111111';
const RUNS = `/api/admin/targets/${TARGET.id}/runs`;

const action = (actionType: string, extra: object = {}) => ({
  id: `act-${actionType}-${Math.random()}`,
  actionType,
  status: 'proposed',
  message: null,
  requiresConfirmation: false,
  person: { id: 'p1', givenName: 'Ada', familyName: 'Lovelace' },
  ...extra,
});

const run = (status: string, extra: object = {}) => ({
  id: RUN_ID,
  status,
  startedAt: new Date().toISOString(),
  finishedAt: null,
  blockedReason: null,
  requiresConfirmation: false,
  error: null,
  actions: [
    action('create_account'),
    action('create_account'),
    action('update_account'),
    action('disable_account'),
    action('grant_entitlement'),
    action('revoke_entitlement'),
  ],
  exceptions: [],
  heldActions: [],
  ...extra,
});

beforeEach(async () => {
  api = await startFakeApi();
  dir = mkdtempSync(join(tmpdir(), 'syntra-cli-'));
  io = testIo({ env: { SYNTRA_CONFIG: join(dir, 'config.json'), SYNTRA_URL: api.url, SYNTRA_TOKEN: TOKEN } });
  api.route('GET /api/admin/targets', { body: { targets: [TARGET] } });
  api.route(`GET ${RUNS}`, { body: { runs: [{ ...run('previewed'), actions: undefined, createAccountCount: 2, heldActions: 0 }] } });
});

afterEach(async () => {
  await api.close();
  rmSync(dir, { recursive: true, force: true });
});

const sent = (method: string, path: string) => api.requests.filter((r) => r.method === method && r.path === path);

describe('provisioning runs', () => {
  it('shows the plan as creates, updates, disables and group changes', async () => {
    api.route(`GET ${RUNS}/${RUN_ID}`, { body: run('previewed') });
    const ran = await syntra(io, 'runs', 'show', '0e514d5c', '--target', 'acme ad');
    expect(ran.code).toBe(EXIT.ok);
    expect(ran.stdout).toContain(`Run ${RUN_ID} on target "Acme AD"`);
    expect(ran.stdout).toContain('Status   previewed, waiting for review');
    expect(ran.stdout).toContain('Plan     2 creates, 1 update, 1 disable, 2 group changes');
    expect(ran.stdout).toMatch(/Ada Lovelace\s+Add to group\s+proposed/);
  });

  it('refuses a target name it cannot find', async () => {
    const ran = await syntra(io, 'runs', 'list', '--target', 'Nope');
    expect(ran.code).toBe(EXIT.refused);
    expect(ran.stderr).toBe('Target "Nope" not found.\n');
  });

  it('starts a run, follows it, and exits 4 when it waits for review', async () => {
    api.route(`POST ${RUNS}`, { status: 202, body: { jobId: 'job-1' } });
    api.route(`GET ${RUNS}`, (_r, nth) => ({ body: { runs: nth < 2 ? [] : [run('running')] } }));
    api.route(`GET ${RUNS}/${RUN_ID}`, (_r, nth) => ({ body: nth < 2 ? run('running') : run('previewed') }));
    const ran = await syntra(io, 'runs', 'start', '--target', TARGET.id, '--follow');
    expect(ran.code).toBe(EXIT.waiting);
    expect(ran.stderr).toContain('Run 0e514d5c started.');
    expect(ran.stderr).toContain('Waiting for review. See the plan with syntra runs show 0e514d5c --target "Acme AD"');
    expect(ran.stdout).toContain('Plan     2 creates, 1 update, 1 disable, 2 group changes');
  });

  it('says why when the job skips instead of starting', async () => {
    api.route(`POST ${RUNS}`, { status: 202, body: { jobId: 'job-1' } });
    api.route(`GET ${RUNS}`, { body: { runs: [] } });
    api.route('GET /api/admin/targets', (_r, nth) => ({
      body: {
        targets: [
          nth < 3 ? TARGET : { ...TARGET, lastSkippedAt: new Date(Date.now() + 1000).toISOString(), lastSkipReason: 'Skipped: run from 15:57 is waiting for review. Apply or cancel it.' },
        ],
      },
    }));
    const ran = await syntra(io, 'runs', 'start', '--target', 'Acme AD', '--follow');
    expect(ran.code).toBe(EXIT.waiting);
    expect(ran.stderr).toContain('Skipped: run from 15:57 is waiting for review. Apply or cancel it.');
  });

  it('asks for the typed run id before applying, and applies nothing on a wrong answer', async () => {
    api.route(`GET ${RUNS}/${RUN_ID}`, { body: run('previewed') });
    const terminal = testIo({ env: io.env, interactive: true });
    terminal.answers.push('nope');
    const ran = await syntra(terminal, 'runs', 'apply', RUN_ID, '--target', 'Acme AD');
    expect(ran.code).toBe(EXIT.failed);
    expect(terminal.prompts[0]).toBe('Apply 6 actions to "Acme AD"? Type 0e514d5c to confirm: ');
    expect(ran.stderr).toContain('Not confirmed. Nothing was changed.');
    expect(sent('POST', `${RUNS}/${RUN_ID}/apply`)).toHaveLength(0);
  });

  it('refuses to apply with no terminal and no --yes', async () => {
    api.route(`GET ${RUNS}/${RUN_ID}`, { body: run('previewed') });
    const ran = await syntra(io, 'runs', 'apply', RUN_ID, '--target', 'Acme AD');
    expect(ran.code).toBe(EXIT.usage);
    expect(ran.stderr).toContain('Run again with --yes.');
    expect(sent('POST', `${RUNS}/${RUN_ID}/apply`)).toHaveLength(0);
  });

  it('applies with --yes and reports every outcome', async () => {
    api.route(`GET ${RUNS}/${RUN_ID}`, { body: run('previewed') });
    api.route(`POST ${RUNS}/${RUN_ID}/apply`, {
      body: { status: 'applied', applied: 6, failed: 0, pendingRetry: 0, inFlight: 0, deferred: 0, refused: 0, skipped: 0 },
    });
    const ran = await syntra(io, 'runs', 'apply', RUN_ID, '--target', 'Acme AD', '--yes');
    expect(ran.code).toBe(EXIT.ok);
    expect(sent('POST', `${RUNS}/${RUN_ID}/apply`)[0]!.body).toEqual({});
    expect(ran.stdout).toContain('Run 0e514d5c is now applied.\n  6 actions applied\n  0 actions failed');
  });

  it('needs --confirm, like the console tick, to apply a blocked run with --yes', async () => {
    const blocked = run('blocked', { requiresConfirmation: true, blockedReason: 'would disable 2 of 10 accounts (20%), above the 10% threshold' });
    api.route(`GET ${RUNS}/${RUN_ID}`, { body: blocked });
    api.route(`POST ${RUNS}/${RUN_ID}/apply`, { body: { status: 'applied', applied: 6, failed: 0, pendingRetry: 0, inFlight: 0, deferred: 0, skipped: 0 } });

    const refused = await syntra(io, 'runs', 'apply', RUN_ID, '--target', 'Acme AD', '--yes');
    expect(refused.code).toBe(EXIT.waiting);
    expect(refused.stderr).toContain('Run 0e514d5c is blocked: would disable 2 of 10 accounts (20%), above the 10% threshold. Apply it with --confirm.');
    expect(sent('POST', `${RUNS}/${RUN_ID}/apply`)).toHaveLength(0);

    const applied = await syntra(io, 'runs', 'apply', RUN_ID, '--target', 'Acme AD', '--yes', '--confirm');
    expect(applied.code).toBe(EXIT.ok);
    expect(sent('POST', `${RUNS}/${RUN_ID}/apply`)[0]!.body).toEqual({ confirm: true });
  });

  it('asks the console question for a blocked run at a terminal, and the typed answer confirms it', async () => {
    api.route(`GET ${RUNS}/${RUN_ID}`, { body: run('blocked', { requiresConfirmation: true, blockedReason: 'first run' }) });
    api.route(`POST ${RUNS}/${RUN_ID}/apply`, { body: { status: 'applied', applied: 6, failed: 0, pendingRetry: 0, inFlight: 0, deferred: 0, skipped: 0 } });
    const terminal = testIo({ env: io.env, interactive: true });
    terminal.answers.push('0e514d5c');
    const ran = await syntra(terminal, 'runs', 'apply', '0e514d5c', '--target', 'Acme AD');
    expect(ran.code).toBe(EXIT.ok);
    expect(terminal.prompts[0]).toBe('Apply this run despite the numbers above? Type 0e514d5c to confirm: ');
    expect(sent('POST', `${RUNS}/${RUN_ID}/apply`)[0]!.body).toEqual({ confirm: true });
  });

  it('refuses a run that is not waiting for review without asking', async () => {
    api.route(`GET ${RUNS}/${RUN_ID}`, { body: run('applied') });
    const ran = await syntra(io, 'runs', 'apply', RUN_ID, '--target', 'Acme AD', '--yes');
    expect(ran.code).toBe(EXIT.refused);
    expect(ran.stderr).toBe('Run 0e514d5c is applied. Only a previewed or blocked run can be applied.\n');
  });

  it('points at --maintenance-reason when the window is closed and an exception is allowed', async () => {
    api.route(`GET ${RUNS}/${RUN_ID}`, { body: run('previewed') });
    api.route(
      `POST ${RUNS}/${RUN_ID}/apply`,
      problem(409, 'maintenance-window-closed', 'Target maintenance window is closed', 'Acme AD accepts writes Mon-Fri 18:00-20:00 UTC', { overrideAllowed: true }),
    );
    const ran = await syntra(io, 'runs', 'apply', RUN_ID, '--target', 'Acme AD', '--yes');
    expect(ran.code).toBe(EXIT.refused);
    expect(ran.stderr).toContain('Leaver removals can go ahead with --maintenance-reason.');
  });

  it('cancels with --yes', async () => {
    api.route(`GET ${RUNS}/${RUN_ID}`, { body: run('previewed') });
    api.route(`POST ${RUNS}/${RUN_ID}/cancel`, { body: { outcome: 'cancelled', run: run('cancelled') } });
    const ran = await syntra(io, 'runs', 'cancel', RUN_ID, '--target', 'Acme AD', '--yes');
    expect(ran.code).toBe(EXIT.ok);
    expect(ran.stdout).toBe('Run 0e514d5c cancelled.\n');
    expect(sent('POST', `${RUNS}/${RUN_ID}/cancel`)[0]!.body).toEqual({});
  });
});

describe('directory sync', () => {
  const SOURCE = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Corp LDAP', type: 'ldap', enabled: true };
  const SYNC_ID = '5e0c1d2e-2222-4222-8222-222222222222';
  const syncRun = (status: string, extra: object = {}) => ({
    id: SYNC_ID, sourceId: SOURCE.id, status, startedAt: '2026-12-06T12:00:00.000Z', recordsRead: 40,
    requiresConfirmation: false, blockedReason: null, error: null, mappingFailures: 0,
    changes: [
      { id: 'c1', changeType: 'create_user', before: null, after: { login: 'ada' }, status: 'proposed', message: null },
      { id: 'c2', changeType: 'deactivate_user', before: { login: 'bob' }, after: null, status: 'proposed', message: null },
    ],
    changeTotal: 2, proposedTotal: 2, page: 1, pageSize: 200, ...extra,
  });

  beforeEach(() => {
    api.route('GET /api/admin/sources', { body: { sources: [SOURCE] } });
  });

  it('starts a sync and follows it to review', async () => {
    api.route(`POST /api/admin/sources/${SOURCE.id}/run`, { status: 202, body: { id: SYNC_ID, status: 'queued' } });
    api.route(`GET /api/admin/sync-runs/${SYNC_ID}`, (_r, nth) => ({ body: nth < 3 ? syncRun(nth === 1 ? 'queued' : 'running') : syncRun('previewed') }));
    const ran = await syntra(io, 'sync', 'start', '--source', 'Corp LDAP', '--follow');
    expect(ran.code).toBe(EXIT.waiting);
    expect(ran.stdout).toContain('Changes       1 create, 1 deactivation');
    expect(ran.stderr).toContain('syntra sync show 5e0c1d2e');
  });

  it('applies a blocked sync only after the typed confirmation, sending confirm', async () => {
    api.route(`GET /api/admin/sync-runs/${SYNC_ID}`, { body: syncRun('blocked', { requiresConfirmation: true, blockedReason: '1 of 2 users (50%) would be deactivated' }) });
    api.route(`POST /api/admin/sync-runs/${SYNC_ID}/apply`, { body: { ...syncRun('applied'), changes: undefined } });
    const terminal = testIo({ env: io.env, interactive: true });
    terminal.answers.push('5e0c1d2e');
    const ran = await syntra(terminal, 'sync', 'apply', SYNC_ID);
    expect(ran.code).toBe(EXIT.ok);
    expect(terminal.prompts[0]).toBe('Over the deactivation threshold. I have read these numbers. Apply anyway? Type 5e0c1d2e to confirm: ');
    expect(sent('POST', `/api/admin/sync-runs/${SYNC_ID}/apply`)[0]!.body).toEqual({ confirm: true });
    expect(ran.stdout).toBe('Sync run 5e0c1d2e is now applied.\n');
  });

  it('cancels a sync that is still reading: stops at the next checkpoint', async () => {
    api.route(`GET /api/admin/sync-runs/${SYNC_ID}`, { body: syncRun('running') });
    api.route(`POST /api/admin/sync-runs/${SYNC_ID}/cancel`, { body: { outcome: 'requested', run: syncRun('running') } });
    const ran = await syntra(io, 'sync', 'cancel', SYNC_ID, '--yes');
    expect(ran.code).toBe(EXIT.ok);
    expect(ran.stdout).toBe('Cancellation requested. Sync run 5e0c1d2e stops at its next checkpoint.\n');
  });
});

describe('stop writes', () => {
  it('stops writes with a reason and an expiry', async () => {
    api.route(`POST /api/admin/targets/${TARGET.id}/external-write-stop`, { body: { paused: true } });
    const ran = await syntra(io, 'writes', 'stop', '--target', 'Acme AD', '--reason', 'Incident 42', '--until', '4h');
    expect(ran.code).toBe(EXIT.ok);
    expect(sent('POST', `/api/admin/targets/${TARGET.id}/external-write-stop`)[0]!.body).toEqual({
      reason: 'Incident 42',
      expiresAt: '2026-12-06T16:00:00.000Z',
    });
    expect(ran.stdout).toBe('Writes to target "Acme AD" stopped until 2026-12-06 16:00 UTC.\n');
  });

  it('exits 4 when the administrator who stopped writes tries to resume them', async () => {
    api.route(
      `POST /api/admin/targets/${TARGET.id}/external-write-resume`,
      problem(403, 'four-eyes-required', 'A second administrator must resume writes', 'Writes to Acme AD were stopped by you. Another administrator resumes them.'),
    );
    const ran = await syntra(io, 'writes', 'resume', '--target', 'Acme AD', '--reason', 'Fixed');
    expect(ran.code).toBe(EXIT.waiting);
    expect(ran.stderr).toBe('A second administrator must resume writes: Writes to Acme AD were stopped by you. Another administrator resumes them.\n');
  });

  it('requires a reason', async () => {
    const ran = await syntra(io, 'writes', 'stop', '--target', 'Acme AD');
    expect(ran.code).toBe(EXIT.usage);
    expect(api.requests).toHaveLength(0);
  });
});
