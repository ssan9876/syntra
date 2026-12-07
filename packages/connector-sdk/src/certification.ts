import { randomUUID } from 'node:crypto';
import { ConnectorClient, ConnectorServiceError, type FetchLike, type ReadBack } from './client.js';
import {
  HEADERS,
  PROTOCOL_VERSION,
  type Account,
  type DescribeResponse,
  type WriteOperation,
  type WriteOperationOf,
  type WriteResultBody,
} from './protocol.js';
import { signRequest } from './signing.js';
import { trimTrailingSlashes } from './url.js';

/**
 * The lifecycle contract every target obeys, written once.
 *
 * Syntra certifies its built-in adapters with this (through
 * `certifyTargetConnector` in `@syntra/connectors`), and a connector author
 * certifies a running service with `certifyConnectorService` below, which adds
 * the protocol checks. Same checks, same names, so a service that passes here
 * passes what Syntra's own adapters pass.
 */

/** The parts of a target the lifecycle checks call. */
export interface CertificationSubject<R extends ReadBackShape> {
  test(): Promise<{ ok: boolean; message: string }>;
  placesAccountsInContainers(): boolean;
  listContainers(): AsyncIterable<{ dn: string }>;
  write(operation: WriteOperationOf<'create_account'> | LifecycleOperation): Promise<WriteResultShape>;
  readBack(anchor: string): Promise<R>;
  /** Every account's anchor, in full. Required for a scenario with `delete`. */
  listAnchors?(): AsyncIterable<string>;
}

export interface ReadBackShape {
  account: unknown;
  entitlementIds: string[];
  enabled: boolean | null;
  complete: boolean;
}

export interface WriteResultShape {
  ok: boolean;
  message: string;
  anchor?: string;
  failure?: string;
}

type LifecycleOperation =
  | WriteOperationOf<'update_account'>
  | WriteOperationOf<'disable_account'>
  | WriteOperationOf<'grant_entitlement'>
  | WriteOperationOf<'revoke_entitlement'>
  | WriteOperationOf<'delete_account'>;

export interface LifecycleScenario<R extends ReadBackShape> {
  name: string;
  create: WriteOperationOf<'create_account'>;
  update?: (anchor: string) => WriteOperationOf<'update_account'>;
  disable?: (anchor: string) => WriteOperationOf<'disable_account'>;
  entitlement?: {
    id: string;
    grant: (anchor: string) => WriteOperationOf<'grant_entitlement'>;
    revoke: (anchor: string) => WriteOperationOf<'revoke_entitlement'>;
  };
  /**
   * Certifies `delete_account`, last, after `disable`: the account is deleted,
   * a repeated delete succeeds, and it is no longer read back or listed.
   */
  delete?: (anchor: string) => WriteOperationOf<'delete_account'>;
  missingAnchor: string;
  assertCreated?: (observed: R) => void;
  assertUpdated?: (observed: R) => void;
}

export interface CertificationReport {
  name: string;
  anchor: string;
  checks: string[];
}

const requireSuccess = (result: WriteResultShape, operation: string): string | undefined => {
  if (!result.ok) {
    throw new Error(`${operation} failed certification: ${result.failure ?? 'unclassified'}: ${result.message}`);
  }
  return result.anchor;
};

/**
 * Real calls against the caller's disposable fixture, never a mock. A target
 * is certified only for the optional operations its scenario includes; an
 * omitted one is unsupported, not silently passed.
 */
export async function runLifecycleCertification<R extends ReadBackShape>(
  subject: CertificationSubject<R>,
  scenario: LifecycleScenario<R>,
): Promise<CertificationReport> {
  const checks: string[] = [];

  // A write reports an operational failure as a result. Syntra records a
  // thrown write as failed and does not retry it, so a throw fails here.
  const write = async (
    operation: Parameters<CertificationSubject<R>['write']>[0],
    what: string,
  ): Promise<WriteResultShape> => {
    try {
      return await subject.write(operation);
    } catch (cause) {
      throw new Error(
        `${what} threw instead of returning a result: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
  };

  const observeComplete = async (anchor: string, operation: string): Promise<R> => {
    const observed = await subject.readBack(anchor);
    if (!observed.complete) throw new Error(`${operation} produced an incomplete read-back`);
    if (!observed.account) throw new Error(`${operation} did not read the account back`);
    return observed;
  };

  const connection = await subject.test();
  if (!connection.ok) throw new Error(`connection test failed certification: ${connection.message}`);
  checks.push('connection');

  // Placement is a declaration, and a run relies on it: a target that says it
  // places accounts in containers but lists none would drop every person as
  // `container_missing`.
  const places = subject.placesAccountsInContainers();
  if (typeof places !== 'boolean') {
    throw new Error('placesAccountsInContainers must answer true or false');
  }
  if (places) {
    let listed = 0;
    for await (const container of subject.listContainers()) {
      void container;
      listed += 1;
    }
    if (listed === 0) {
      throw new Error(
        'the connector places accounts in containers but listed none, so a run could never create an account',
      );
    }
  }
  checks.push('container-placement');

  const created = await write(scenario.create, 'create');
  const anchor = requireSuccess(created, 'create');
  if (!anchor) throw new Error('create succeeded without returning an anchor');
  checks.push('create');

  const retried = await write(scenario.create, 'idempotent create retry');
  const retryAnchor = requireSuccess(retried, 'idempotent create retry');
  if (retryAnchor !== anchor) {
    throw new Error(`idempotent create retry returned ${retryAnchor ?? 'no anchor'} instead of ${anchor}`);
  }
  checks.push('idempotent-create');

  let observed = await observeComplete(anchor, 'create');
  if (observed.enabled !== scenario.create.enabled) {
    throw new Error(`create read-back reported enabled=${String(observed.enabled)}`);
  }
  scenario.assertCreated?.(observed);
  checks.push('create-read-back');

  if (scenario.update) {
    const operation = scenario.update(anchor);
    requireSuccess(await write(operation, 'update'), 'update');
    requireSuccess(await write(operation, 'idempotent update retry'), 'idempotent update retry');
    observed = await observeComplete(anchor, 'update');
    scenario.assertUpdated?.(observed);
    checks.push('update', 'idempotent-update', 'update-read-back');
  }

  if (scenario.entitlement) {
    requireSuccess(await write(scenario.entitlement.grant(anchor), 'entitlement grant'), 'entitlement grant');
    observed = await observeComplete(anchor, 'entitlement grant');
    if (!observed.entitlementIds.includes(scenario.entitlement.id)) {
      throw new Error('granted entitlement was absent from read-back');
    }
    requireSuccess(await write(scenario.entitlement.revoke(anchor), 'entitlement revoke'), 'entitlement revoke');
    observed = await observeComplete(anchor, 'entitlement revoke');
    if (observed.entitlementIds.includes(scenario.entitlement.id)) {
      throw new Error('revoked entitlement remained in read-back');
    }
    checks.push('grant-read-back', 'revoke-read-back');
  }

  if (scenario.disable) {
    const operation = scenario.disable(anchor);
    requireSuccess(await write(operation, 'disable'), 'disable');
    requireSuccess(await write(operation, 'idempotent disable retry'), 'idempotent disable retry');
    observed = await observeComplete(anchor, 'disable');
    if (observed.enabled !== false) throw new Error('disabled account read back as enabled');
    checks.push('disable', 'idempotent-disable', 'disable-read-back');
  }

  const missing = await write(
    {
      op: 'disable_account',
      actionId: `${scenario.create.actionId}-missing`,
      anchor: scenario.missingAnchor,
      reason: 'connector certification missing-object probe',
    },
    'missing-object probe',
  );
  if (missing.ok || missing.failure !== 'not_found') {
    throw new Error(
      `missing object was classified as ${missing.ok ? 'success' : (missing.failure ?? 'unclassified')}`,
    );
  }
  checks.push('missing-object');

  if (scenario.delete) {
    // Only a disabled account is deleted, so a scenario without a disable
    // cannot certify a delete.
    if (!scenario.disable) throw new Error('a delete scenario needs disable: only a disabled account is deleted');
    const listAnchors = subject.listAnchors?.bind(subject);
    if (!listAnchors) throw new Error('a delete scenario needs listAnchors to check the account is no longer listed');
    checks.push(
      ...(await certifyDelete(
        scenario.delete(anchor),
        (operation, what) => write(operation, what),
        () => subject.readBack(anchor),
        listAnchors,
      )),
    );
  }

  // Every write above returned rather than threw.
  checks.push('write-never-throws');

  return { name: scenario.name, anchor, checks };
}

/**
 * The delete checks, shared by an adapter's scenario and a service that
 * declares `delete_account`: the account is deleted, a repeated delete
 * succeeds, and it is neither read back nor listed afterwards.
 */
async function certifyDelete(
  operation: WriteOperationOf<'delete_account'>,
  write: (operation: WriteOperationOf<'delete_account'>, what: string) => Promise<WriteResultShape>,
  readBack: () => Promise<ReadBackShape>,
  listAnchors: () => AsyncIterable<string>,
): Promise<string[]> {
  requireSuccess(await write(operation, 'delete'), 'delete');
  requireSuccess(await write(operation, 'idempotent delete retry'), 'idempotent delete retry');
  const observed = await readBack();
  if (observed.account) throw new Error(`deleted account ${operation.anchor} was still read back`);
  for await (const listed of listAnchors()) {
    if (listed === operation.anchor) throw new Error(`deleted account ${operation.anchor} was still listed`);
  }
  return ['delete', 'idempotent-delete', 'delete-read-back', 'delete-list'];
}

// ----------------------------------------------------- a running service

/**
 * A service's delete is certified when it declares `delete_account`, after
 * every other check, so the scenario has no `delete` of its own.
 */
export interface ServiceCertificationOptions extends Omit<LifecycleScenario<ReadBack>, 'name' | 'delete'> {
  /** The running service, e.g. `http://127.0.0.1:8080`. */
  baseUrl: string;
  /** The shared secret it was started with. */
  secret: string;
  name?: string;
  /**
   * The login to rename the account to. Required when the service declares
   * `rename_account`, which is then certified.
   */
  renameTo?: string;
  timeoutMs?: number;
  pageSize?: number;
  fetch?: FetchLike;
}

/** The page size the paging check walks with, and how many pages it allows. */
const PAGING_PAGE_SIZE = 1;
const MAX_PAGING_PAGES = 10_000;

/**
 * Certifies a running connector service: the protocol checks first (a wrong
 * signature, a stale timestamp, a replayed nonce and a foreign protocol
 * version are all refused), then the lifecycle above through the same client
 * Syntra uses.
 *
 * Point it at a disposable target. It creates, changes and disables an
 * account, and deletes it when the service declares `delete_account`.
 */
export async function certifyConnectorService(options: ServiceCertificationOptions): Promise<CertificationReport> {
  const client = new ConnectorClient({
    baseUrl: options.baseUrl,
    secret: options.secret,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const fetcher: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const base = trimTrailingSlashes(options.baseUrl);
  const pageSize = options.pageSize ?? 100;
  const protocolChecks: string[] = [];

  const described = await client.describe();
  const incompatible = ConnectorClient.incompatibility(described);
  if (incompatible) throw new Error(incompatible);
  protocolChecks.push('handshake');

  const raw = async (
    method: string,
    headers: Record<string, string>,
    body = '{}',
  ): Promise<number> => {
    const response = await fetcher(`${base}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    });
    await response.text();
    return response.status;
  };
  const signedHeaders = (method: string, body: string, overrides: { now?: number; nonce?: string; secret?: string } = {}) => {
    const signed = signRequest(overrides.secret ?? options.secret, method, body, {
      ...(overrides.now === undefined ? {} : { now: overrides.now }),
      nonce: overrides.nonce ?? randomUUID(),
    });
    return {
      [HEADERS.version]: String(PROTOCOL_VERSION),
      [HEADERS.timestamp]: signed.timestamp,
      [HEADERS.nonce]: signed.nonce,
      [HEADERS.signature]: signed.signature,
    };
  };
  const expect = (status: number, wanted: number, what: string) => {
    if (status !== wanted) throw new Error(`${what}: the service answered HTTP ${status}, expected ${wanted}`);
  };

  expect(await raw('test', {}), 401, 'an unsigned request was not refused');
  expect(
    await raw('test', signedHeaders('test', '{}', { secret: `${options.secret}-wrong` })),
    401,
    'a request signed with the wrong secret was not refused',
  );
  expect(
    await raw('test', signedHeaders('test', '{}', { now: Date.now() - 3_600_000 })),
    401,
    'a request signed an hour ago was not refused',
  );
  expect(
    await raw('test', signedHeaders('test', '{}', { now: Date.now() + 3_600_000 })),
    401,
    'a request signed an hour ahead was not refused',
  );
  const replayed = signedHeaders('test', '{}');
  expect(await raw('test', replayed), 200, 'a correctly signed request was refused');
  expect(await raw('test', replayed), 401, 'a replayed request was not refused');
  // The signature covers the body: the same headers with another body fail.
  expect(
    await raw('accounts.list', signedHeaders('accounts.list', '{"cursor":null,"pageSize":1}'), '{"cursor":null,"pageSize":2}'),
    401,
    'a request whose body was changed after signing was not refused',
  );
  protocolChecks.push('signature');

  expect(
    await raw('test', { ...signedHeaders('test', '{}'), [HEADERS.version]: '999' }),
    400,
    'a request in protocol version 999 was not refused',
  );
  protocolChecks.push('version');

  try {
    await client.call('accounts.list', { cursor: null, pageSize });
  } catch (cause) {
    throw new Error(`accounts.list failed certification: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
  }
  protocolChecks.push('accounts-list');

  const places = described.capabilities.placesAccountsInContainers;
  const lifecycle = await runLifecycleCertification<ReadBack>(
    {
      test: async () => {
        try {
          return await client.test();
        } catch (cause) {
          return { ok: false, message: cause instanceof ConnectorServiceError ? cause.message : String(cause) };
        }
      },
      placesAccountsInContainers: () => places,
      listContainers: () => client.containers(pageSize),
      write: (operation): Promise<WriteResultBody> => client.write(operation),
      readBack: (anchor) => client.readBack(anchor),
    },
    { ...options, name: options.name ?? described.connector.name },
  );

  const after = await certifyBeyondLifecycle(client, described, options, lifecycle.anchor);
  return { ...lifecycle, checks: [...protocolChecks, ...lifecycle.checks, ...after] };
}

/**
 * The checks only a service gets: a taken login, paging, membership reads,
 * and every optional write the service declares.
 */
async function certifyBeyondLifecycle(
  client: ConnectorClient,
  described: DescribeResponse,
  options: ServiceCertificationOptions,
  anchor: string,
): Promise<string[]> {
  const checks: string[] = [];
  const declared = new Set(described.capabilities.operations);
  const actionId = (suffix: string) => `${options.create.actionId}-${suffix}`;
  const succeed = async (operation: WriteOperation, what: string) => {
    const result = await client.write(operation);
    if (!result.ok) throw new Error(`${what} failed certification: ${result.failure}: ${result.message}`);
  };
  const read = async (what: string): Promise<ReadBack> => {
    const observed = await client.readBack(anchor);
    if (!observed.complete || !observed.account) throw new Error(`${what} produced an incomplete read-back`);
    return observed;
  };

  // The same login under another action is somebody else's account.
  const taken = await client.write({ ...options.create, actionId: actionId('other') });
  if (taken.ok || taken.failure !== 'conflict') {
    throw new Error(
      `a create of ${options.create.correlationKey} under another actionId was answered ` +
        `${taken.ok ? 'ok' : taken.failure}, expected conflict`,
    );
  }
  checks.push('create-conflict');

  const accounts = await walk('accounts.list', async (cursor) => {
    const page = await client.call('accounts.list', { cursor, pageSize: PAGING_PAGE_SIZE });
    return { ids: page.accounts.map((a) => a.anchor), nextCursor: page.nextCursor };
  });
  if (!accounts.has(anchor)) throw new Error(`accounts.list paged ${PAGING_PAGE_SIZE} at a time never returned ${anchor}`);
  if (described.capabilities.entitlements) {
    const entitlements = await walk('entitlements.list', async (cursor) => {
      const page = await client.call('entitlements.list', { cursor, pageSize: PAGING_PAGE_SIZE });
      return { ids: page.entitlements.map((e) => e.id), nextCursor: page.nextCursor };
    });
    if (options.entitlement && !entitlements.has(options.entitlement.id)) {
      throw new Error(`entitlements.list paged ${PAGING_PAGE_SIZE} at a time never returned ${options.entitlement.id}`);
    }
  }
  checks.push('paging');

  if (options.entitlement && described.capabilities.entitlements) {
    const { id } = options.entitlement;
    await succeed({ ...options.entitlement.grant(anchor), actionId: actionId('members-grant') }, 'entitlement grant');
    if (!(await client.entitlementMembers(id)).includes(anchor)) {
      throw new Error(`entitlements.members for ${id} left out ${anchor} after a grant`);
    }
    await succeed({ ...options.entitlement.revoke(anchor), actionId: actionId('members-revoke') }, 'entitlement revoke');
    if ((await client.entitlementMembers(id)).includes(anchor)) {
      throw new Error(`entitlements.members for ${id} still listed ${anchor} after a revoke`);
    }
    checks.push('entitlement-members');
  }

  if (declared.has('enable_account')) {
    const operation = { op: 'enable_account' as const, actionId: actionId('enable'), anchor };
    await succeed(operation, 'enable');
    await succeed(operation, 'idempotent enable retry');
    if ((await read('enable')).enabled !== true) throw new Error('enabled account read back as disabled');
    checks.push('enable', 'enable-read-back');
  }

  if (declared.has('rename_account')) {
    if (options.renameTo === undefined) {
      throw new Error('the service declares rename_account: give renameTo, a login the account may be renamed to');
    }
    const operation = {
      op: 'rename_account' as const,
      actionId: actionId('rename'),
      anchor,
      correlationKey: options.renameTo,
    };
    await succeed(operation, 'rename');
    await succeed(operation, 'idempotent rename retry');
    const renamed = (await read('rename')).account as Account;
    if (renamed.correlationKey !== options.renameTo) {
      throw new Error(`renamed account read back as ${renamed.correlationKey}, expected ${options.renameTo}`);
    }
    checks.push('rename', 'rename-read-back');
  }

  if (declared.has('archive_account')) {
    const managed = options.entitlement && described.capabilities.entitlements ? options.entitlement : undefined;
    if (managed) await succeed({ ...managed.grant(anchor), actionId: actionId('archive-grant') }, 'entitlement grant');
    const operation = {
      op: 'archive_account' as const,
      actionId: actionId('archive'),
      anchor,
      entitlementDns: managed ? [managed.id] : [],
    };
    await succeed(operation, 'archive');
    await succeed(operation, 'idempotent archive retry');
    const archived = await read('archive');
    if (archived.enabled !== false) throw new Error('archived account read back as enabled');
    if (managed && archived.entitlementIds.includes(managed.id)) {
      throw new Error(`archived account still holds ${managed.id}`);
    }
    checks.push('archive', 'archive-read-back');
  }

  // Last: nothing can be checked on the account after it.
  if (declared.has('delete_account')) {
    if (!declared.has('disable_account')) {
      throw new Error('the service declares delete_account but not disable_account: only a disabled account is deleted');
    }
    await succeed(
      { op: 'disable_account', actionId: actionId('delete-disable'), anchor, reason: 'connector certification delete' },
      'disable before delete',
    );
    checks.push(
      ...(await certifyDelete(
        { op: 'delete_account', actionId: actionId('delete'), anchor },
        (operation) => client.write(operation),
        () => client.readBack(anchor),
        async function* () {
          for await (const account of client.accounts(options.pageSize ?? 100)) yield account.anchor;
        },
      )),
    );
  }

  return checks;
}

/**
 * Walks a list to its end. A page larger than asked for, an id seen twice, a
 * cursor seen twice or a list that does not end fails it.
 */
async function walk(
  method: string,
  fetchPage: (cursor: string | null) => Promise<{ ids: string[]; nextCursor: string | null }>,
): Promise<Set<string>> {
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  for (let pages = 0; pages < MAX_PAGING_PAGES; pages += 1) {
    const page = await fetchPage(cursor);
    if (page.ids.length > PAGING_PAGE_SIZE) {
      throw new Error(`${method} answered ${page.ids.length} items to a request for ${PAGING_PAGE_SIZE}`);
    }
    for (const id of page.ids) {
      if (seen.has(id)) throw new Error(`${method} returned ${id} twice while paging`);
      seen.add(id);
    }
    if (page.nextCursor === null) return seen;
    if (cursors.has(page.nextCursor)) throw new Error(`${method} returned the cursor ${page.nextCursor} twice`);
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  throw new Error(`${method} did not end within ${MAX_PAGING_PAGES} pages of ${PAGING_PAGE_SIZE}`);
}
