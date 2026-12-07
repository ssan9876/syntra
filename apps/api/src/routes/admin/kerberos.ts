import type { FastifyInstance } from 'fastify';
import {
  kerberosKeytabRequest,
  kerberosSettingsRequest,
  type KerberosSettingsResponse,
} from '@syntra/contracts';
import {
  KerberosConfigError,
  PERMISSIONS,
  getKerberosSettings,
  keyServes,
  recordEvent,
  removeKerberosKeys,
  saveKerberosSettings,
  storeKerberosKeys,
  type KerberosSettings,
  type MasterKeyProvider,
} from '@syntra/core';
import { etypeName, KeytabError, parseKeytab } from '@syntra/protocols';
import { ProblemError } from '../../plugins/problem-json.js';
import { requirePermission } from '../../plugins/require-permission.js';
import { requireSession } from '../../plugins/require-session.js';

export interface AdminKerberosRouteOptions {
  /** Seals the keytab's keys on their way into the vault. */
  keyProvider: MasterKeyProvider;
}

const EMPTY: KerberosSettingsResponse = {
  enabled: false,
  realm: '',
  servicePrincipal: '',
  directorySourceId: null,
  matchBy: 'samAccountName',
  keys: [],
  keytabUploadedAt: null,
};

function view(settings: KerberosSettings | null): KerberosSettingsResponse {
  if (!settings) return EMPTY;
  return {
    enabled: settings.enabled,
    realm: settings.realm,
    servicePrincipal: settings.servicePrincipal,
    directorySourceId: settings.directorySourceId,
    matchBy: settings.matchBy,
    keys: settings.keys.map((k) => ({
      principal: k.principal,
      realm: k.realm,
      kvno: k.kvno,
      etype: etypeName(k.etype),
      matches: keyServes(k, settings),
    })),
    keytabUploadedAt: settings.keytabUploadedAt?.toISOString() ?? null,
  };
}

async function configError<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (cause) {
    if (cause instanceof KerberosConfigError) {
      throw new ProblemError(400, 'invalid-kerberos-settings', 'Windows sign-in not saved', cause.message, {
        ...(cause.field ? { errors: [{ path: cause.field, message: cause.message }] } : {}),
      });
    }
    throw cause;
  }
}

/**
 * Windows sign-in (Kerberos) settings.
 *
 * The keytab goes in and never comes out: the response lists each key's
 * principal, version and enctype, never its bytes, and no route returns the
 * vault name either. Only AES keys are kept; the upload answer names what was
 * left out so an administrator sees an RC4-only keytab for what it is.
 */
export async function registerAdminKerberosRoutes(
  app: FastifyInstance,
  options: AdminKerberosRouteOptions,
): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));

  app.get(
    '/kerberos',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_READ) },
    async (request): Promise<KerberosSettingsResponse> =>
      view(await request.db((tx) => getKerberosSettings(tx))),
  );

  app.put(
    '/kerberos',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) },
    async (request): Promise<KerberosSettingsResponse> => {
      const body = kerberosSettingsRequest.parse(request.body);
      const saved = await request.db(async (tx) => {
        const before = await getKerberosSettings(tx);
        const after = await configError(() => saveKerberosSettings(tx, body));
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'kerberos.settings_changed',
          targetType: 'KerberosConfig',
          targetId: null,
          outcome: 'success',
          sourceIp: request.ip,
          payload: {
            enabled: after.enabled,
            wasEnabled: before?.enabled ?? false,
            realm: after.realm,
            servicePrincipal: after.servicePrincipal,
            directorySourceId: after.directorySourceId,
            matchBy: after.matchBy,
          },
        });
        return after;
      });
      return view(saved);
    },
  );

  app.put(
    '/kerberos/keytab',
    {
      preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE),
      bodyLimit: 128 * 1024,
    },
    async (request): Promise<KerberosSettingsResponse> => {
      const body = kerberosKeytabRequest.parse(request.body);
      let parsed;
      try {
        parsed = parseKeytab(Buffer.from(body.keytab, 'base64'));
      } catch (cause) {
        if (cause instanceof KeytabError) {
          throw new ProblemError(400, 'invalid-keytab', 'Keytab not read', cause.message, {
            errors: [{ path: 'keytab', message: cause.message }],
          });
        }
        throw cause;
      }
      const saved = await request.db(async (tx) => {
        const after = await configError(() => storeKerberosKeys(tx, options.keyProvider, parsed.keys));
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'kerberos.keytab_uploaded',
          targetType: 'KerberosConfig',
          targetId: null,
          outcome: 'success',
          sourceIp: request.ip,
          // What the keytab holds, never the keys.
          payload: {
            keys: after.keys.map((k) => ({ principal: `${k.principal}@${k.realm}`, kvno: k.kvno, etype: etypeName(k.etype) })),
            skipped: parsed.skipped.map((k) => ({ principal: `${k.principal}@${k.realm}`, kvno: k.kvno, etype: k.etype })),
          },
        });
        return after;
      });
      return { ...view(saved), skipped: parsed.skipped };
    },
  );

  app.delete(
    '/kerberos/keytab',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) },
    async (request): Promise<KerberosSettingsResponse> => {
      const saved = await request.db(async (tx) => {
        const after = await removeKerberosKeys(tx);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'kerberos.keytab_removed',
          targetType: 'KerberosConfig',
          targetId: null,
          outcome: 'success',
          sourceIp: request.ip,
          payload: {},
        });
        return after;
      });
      return view(saved);
    },
  );
}
