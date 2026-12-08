import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  idParam,
  radiusClientCreateRequest,
  radiusConfigRequest,
  type RadiusClientSecretResponse,
  type RadiusConfigResponse,
} from '@syntra/contracts';
import {
  PERMISSIONS,
  RadiusConfigError,
  createRadiusClient,
  deleteRadiusClient,
  findApplication,
  findRadiusConfig,
  recordEvent,
  rotateRadiusClientSecret,
  upsertRadiusConfig,
  type MasterKeyProvider,
  type RadiusClientView,
  type RadiusConfigView,
} from '@syntra/core';
import { parseCidr } from '@syntra/protocols/radius';
import { ProblemError } from '../plugins/problem-json.js';
import { requirePermission } from '../plugins/require-permission.js';
import { requireSession } from '../plugins/require-session.js';

export const radiusClientParams = z.object({ id: z.string().uuid(), clientId: z.string().uuid() });

function clientView(row: RadiusClientView): RadiusConfigResponse['clients'][number] {
  return {
    id: row.id,
    name: row.name,
    address: row.address,
    createdAt: row.createdAt.toISOString(),
    secretSetAt: row.secretSetAt.toISOString(),
  };
}

function configResponse(config: RadiusConfigView): RadiusConfigResponse {
  return {
    applicationId: config.applicationId,
    primaryPasswordAllowed: config.primaryPasswordAllowed,
    totpRequired: config.totpRequired,
    replyAttributes: config.replyAttributes,
    clients: config.clients.map(clientView),
  };
}

function configProblem(err: unknown): never {
  if (err instanceof RadiusConfigError) {
    const title = err.field === 'replyAttributes' ? 'RADIUS settings not saved' : 'Client not added';
    throw new ProblemError(422, 'invalid-radius-config', title, err.message, { errors: [{ path: err.field, message: err.message }] });
  }
  throw err;
}

/** RADIUS application settings and clients. */
export async function registerAdminRadiusRoutes(app: FastifyInstance, options: { keyProvider: MasterKeyProvider }): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));
  const manage = { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) };
  const read = { preHandler: requirePermission(PERMISSIONS.ACCESS_READ) };

  const requireRadiusApplication = async (request: FastifyRequest, id: string) => {
    const application = await request.db((tx) => findApplication(tx, id));
    if (!application) throw new ProblemError(404, 'not-found', 'No such application');
    if (application.type !== 'radius') {
      throw new ProblemError(409, 'wrong-application-type', 'That application is not a RADIUS application');
    }
    return application;
  };

  /** The settings, made with the defaults the first time they are needed. */
  const ensureConfig = (request: FastifyRequest, id: string) =>
    request.db(async (tx) => {
      const existing = await findRadiusConfig(tx, id);
      if (existing) return existing;
      return upsertRadiusConfig(tx, id, { primaryPasswordAllowed: false, totpRequired: false, replyAttributes: [] });
    });

  app.get('/applications/:id/radius', read, async (request) => {
    const { id } = idParam.parse(request.params);
    await requireRadiusApplication(request, id);
    const config = await request.db((tx) => findRadiusConfig(tx, id));
    if (!config) throw new ProblemError(404, 'not-found', 'Not configured');
    return configResponse(config);
  });

  app.put('/applications/:id/radius', manage, async (request) => {
    const { id } = idParam.parse(request.params);
    const body = radiusConfigRequest.parse(request.body);
    await requireRadiusApplication(request, id);
    return request.db(async (tx) => {
      const existing = await findRadiusConfig(tx, id);
      const next = {
        primaryPasswordAllowed: body.primaryPasswordAllowed ?? existing?.primaryPasswordAllowed ?? false,
        totpRequired: body.totpRequired ?? existing?.totpRequired ?? false,
        replyAttributes: body.replyAttributes ?? existing?.replyAttributes ?? [],
      };
      const saved = await upsertRadiusConfig(tx, id, next).catch(configProblem);
      await recordEvent(tx, {
        actorUserId: request.session.userId,
        action: 'access.radius_configured',
        targetType: 'Application',
        targetId: id,
        outcome: 'success',
        sourceIp: request.ip,
        payload: next,
      });
      return configResponse(saved);
    });
  });

  app.post('/applications/:id/radius/clients', manage, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const body = radiusClientCreateRequest.parse(request.body);
    await requireRadiusApplication(request, id);
    const cidr = parseCidr(body.address);
    if (!cidr) {
      throw new ProblemError(422, 'invalid-radius-config', 'Client not added', `${body.address} is not an IP address or CIDR range.`, {
        errors: [{ path: 'address', message: 'invalid_address' }],
      });
    }
    await ensureConfig(request, id);
    const made = await request.db(async (tx) => {
      const created = await createRadiusClient(tx, options.keyProvider, {
        applicationId: id,
        name: body.name,
        address: cidr.text,
        createdBy: request.session.userId,
      }).catch(configProblem);
      await recordEvent(tx, {
        actorUserId: request.session.userId,
        action: 'access.radius_client_created',
        targetType: 'Application',
        targetId: id,
        outcome: 'success',
        sourceIp: request.ip,
        payload: { clientId: created.client.id, name: created.client.name, address: created.client.address },
      });
      return created;
    });
    const response: RadiusClientSecretResponse = { client: clientView(made.client), secret: made.secret };
    return reply.code(201).send(response);
  });

  app.post('/applications/:id/radius/clients/:clientId/secret', manage, async (request) => {
    const { id, clientId } = radiusClientParams.parse(request.params);
    await requireRadiusApplication(request, id);
    return request.db(async (tx): Promise<RadiusClientSecretResponse> => {
      const rotated = await rotateRadiusClientSecret(tx, options.keyProvider, { applicationId: id, clientId });
      if (!rotated) throw new ProblemError(404, 'not-found', 'Client not found');
      await recordEvent(tx, {
        actorUserId: request.session.userId,
        action: 'access.radius_client_secret_replaced',
        targetType: 'Application',
        targetId: id,
        outcome: 'success',
        sourceIp: request.ip,
        payload: { clientId, name: rotated.client.name },
      });
      return { client: clientView(rotated.client), secret: rotated.secret };
    });
  });

  app.delete('/applications/:id/radius/clients/:clientId', manage, async (request, reply) => {
    const { id, clientId } = radiusClientParams.parse(request.params);
    await requireRadiusApplication(request, id);
    await request.db(async (tx) => {
      const removed = await deleteRadiusClient(tx, { applicationId: id, clientId });
      if (!removed) throw new ProblemError(404, 'not-found', 'Client not found');
      await recordEvent(tx, {
        actorUserId: request.session.userId,
        action: 'access.radius_client_deleted',
        targetType: 'Application',
        targetId: id,
        outcome: 'success',
        sourceIp: request.ip,
        payload: { clientId, name: removed.name, address: removed.address },
      });
    });
    return reply.code(204).send();
  });
}
