import { ApiClient } from '../client.js';
import {
  checkTokenShape,
  configPath,
  normaliseUrl,
  profileName,
  readConfig,
  writeConfig,
  TOKEN_PREFIX,
} from '../config.js';
import { connect, type Command, type Context } from '../context.js';
import { UsageError } from '../errors.js';
import { OPERATION_INDEX, type Operations } from '../generated/api.js';
import { cell, json, shortDate, table } from '../output.js';

type Whoami = Operations['getWhoami']['response'];

/**
 * What each command calls, so `whoami` can say which of them this
 * credential may run, from the permissions the contract publishes.
 */
export const COMMAND_OPERATIONS: readonly [command: string, operationId: string][] = [
  ['people', 'getPersons'],
  ['accounts', 'getUsers'],
  ['groups', 'getGroups'],
  ['applications', 'getApplications'],
  ['targets', 'getTargets'],
  ['sources', 'getSources'],
  ['incidents', 'getIncidents'],
  ['work', 'getEmployeeWork'],
  ['runs list/show', 'getTargetsByIdRunsByRunId'],
  ['runs start', 'postTargetsByIdRuns'],
  ['runs apply', 'postTargetsByIdRunsByRunIdApply'],
  ['runs cancel', 'postTargetsByIdRunsByRunIdCancel'],
  ['sync list/show', 'getSyncRunsById'],
  ['sync start', 'postSourcesByIdRun'],
  ['sync apply', 'postSyncRunsByIdApply'],
  ['sync cancel', 'postSyncRunsByIdCancel'],
  ['writes stop', 'postTargetsByIdExternalWriteStop'],
  ['writes resume', 'postTargetsByIdExternalWriteResume'],
  ['change-requests', 'getChangeRequestsById'],
];

export interface Capability {
  command: string;
  allowed: boolean;
  /** What is missing, in words: a permission, or "session only". */
  missing: string;
}

export function capabilities(whoami: Whoami): Capability[] {
  const held = new Set(whoami.permissions);
  const viaToken = whoami.credential.kind === 'token';
  return COMMAND_OPERATIONS.map(([command, operationId]) => {
    const entry = OPERATION_INDEX.find((operation) => operation.operationId === operationId);
    if (!entry) return { command, allowed: false, missing: 'not in this API version' };
    if (viaToken && !entry.tokenAllowed) return { command, allowed: false, missing: 'session only' };
    const lacking = entry.permissions.filter((permission) => !held.has(permission));
    return { command, allowed: lacking.length === 0, missing: lacking.join(', ') };
  });
}

export const whoamiCommand: Command = {
  words: ['whoami'],
  summary: 'Show the account, tenant and scopes of the token in use',
  usage: '[--json]',
  online: true,
  async run(ctx) {
    const client = ctx.client();
    const me = await client.call('getWhoami');
    if (ctx.json) {
      ctx.out(json({ server: client.baseUrl, ...me, commands: capabilities(me) }));
      return;
    }
    printWhoami(ctx, client.baseUrl, me);
  },
};

function printWhoami(ctx: Context, server: string, me: Whoami): void {
  const credential = me.credential;
  const lines: [string, string][] = [
    ['Account', `${me.account.login} (${me.account.displayName})${me.account.kind === 'service' ? ', service account' : ''}`],
    ['Tenant', `${me.tenant.name} (${me.tenant.slug})`],
    ['Server', server],
    [
      'Credential',
      credential.kind === 'token'
        ? `token "${credential.tokenName ?? ''}", ${credential.expiresAt ? `expires ${shortDate(credential.expiresAt)} UTC` : 'never expires'}`
        : 'console session',
    ],
    ['Scopes', credential.kind === 'session' ? '-' : credential.scopes.length === 0 ? "all of the account's permissions" : credential.scopes.join(', ')],
    ['Permissions', cell(me.permissions)],
  ];
  const width = Math.max(...lines.map(([label]) => label.length));
  ctx.out(lines.map(([label, value]) => `${label.padEnd(width)}  ${value}`).join('\n') + '\n\n');
  ctx.out(
    table(capabilities(me), [
      { header: 'Command', value: (row) => row.command },
      { header: 'Allowed', value: (row) => row.allowed },
      { header: 'Missing', value: (row) => row.missing },
    ]),
  );
}

export const loginCommand: Command = {
  words: ['login'],
  summary: 'Store a server address and API token in a profile',
  usage: '[--url <url>] [--profile <name>] [--ca-file <path>]',
  online: false,
  async run(ctx) {
    const { io } = ctx;
    const file = readConfig(io);
    const name = profileName(io, ctx.connection, file);
    const existing = file.profiles[name] ?? {};

    let url = normaliseUrl(ctx.connection.url ?? io.env.SYNTRA_URL ?? existing.url ?? null);
    if (url === null) {
      if (!io.interactive) throw new UsageError('No server address. Pass --url.');
      url = normaliseUrl(await io.readLine('Server address (https://…): '));
      if (url === null) throw new UsageError('No server address. Nothing was saved.');
    }
    const caFile = ctx.connection.caFile ?? existing.caFile ?? null;

    // Read without echo from the terminal, or whole from a pipe. Never from
    // an argument, and never printed back.
    const token = await io.readSecret(
      `API token for ${url} (${TOKEN_PREFIX}…, from Users → the account → API tokens; input is hidden): `,
    );
    if (token === '') throw new UsageError('No token entered. Nothing was saved.');
    checkTokenShape(token, 'input');

    const client: ApiClient = connect(ctx, url, token, caFile);
    const me = await client.call('getWhoami');

    file.profiles[name] = { url, token, ...(caFile === null ? {} : { caFile }) };
    if (!file.defaultProfile) file.defaultProfile = name;
    const path = writeConfig(io, file);
    if (ctx.json) {
      ctx.out(json({ profile: name, path, server: url, account: me.account, tenant: me.tenant }));
      return;
    }
    ctx.out(
      `Signed in to ${me.tenant.name} as ${me.account.login}` +
        `${me.credential.tokenName ? ` with token "${me.credential.tokenName}"` : ''}. Saved to profile "${name}" in ${path}.\n`,
    );
  },
};

export const logoutCommand: Command = {
  words: ['logout'],
  summary: 'Remove the stored token from a profile',
  usage: '[--profile <name>]',
  online: false,
  async run(ctx) {
    const { io } = ctx;
    const file = readConfig(io);
    const name = profileName(io, ctx.connection, file);
    const profile = file.profiles[name];
    if (!profile?.token) {
      ctx.out(`Profile "${name}" holds no token.\n`);
      return;
    }
    delete profile.token;
    writeConfig(io, file);
    ctx.out(`Token removed from profile "${name}" in ${configPath(io)}. Revoke it in the console to stop it working.\n`);
  },
};
