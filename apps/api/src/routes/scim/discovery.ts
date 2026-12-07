import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  SCIM_BULK_MAX_OPERATIONS,
  SCIM_BULK_MAX_PAYLOAD_SIZE,
  SCIM_GROUP_SCHEMA,
  SCIM_LIST_SCHEMA,
  SCIM_USER_SCHEMA,
  ScimError,
} from '@syntra/core';
import { SCIM_MAX_RESULTS, scimBaseUrl } from './index.js';

/** RFC 7644 §4: the discovery endpoints are not searchable, and say so with 403. */
function refuseFilter(request: FastifyRequest): void {
  const query = (request.query ?? {}) as Record<string, string | undefined>;
  if (query.filter !== undefined) {
    throw new ScimError(403, null, 'Filtering is not supported on this endpoint.');
  }
}

const list = (resources: unknown[]) => ({
  schemas: [SCIM_LIST_SCHEMA],
  totalResults: resources.length,
  itemsPerPage: resources.length,
  startIndex: 1,
  Resources: resources,
});

const attribute = (
  name: string,
  type: string,
  description: string,
  extra: Record<string, unknown> = {},
) => ({
  name,
  type,
  multiValued: false,
  description,
  required: false,
  caseExact: false,
  mutability: 'readWrite',
  returned: 'default',
  uniqueness: 'none',
  ...extra,
});

function resourceTypes(base: string) {
  return [
    {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
      id: 'User',
      name: 'User',
      endpoint: '/Users',
      description: 'An account. Owned by the SCIM source that pushed it.',
      schema: SCIM_USER_SCHEMA,
      meta: { resourceType: 'ResourceType', location: `${base}/ResourceTypes/User` },
    },
    {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
      id: 'Group',
      name: 'Group',
      endpoint: '/Groups',
      description: 'A group and its members.',
      schema: SCIM_GROUP_SCHEMA,
      meta: { resourceType: 'ResourceType', location: `${base}/ResourceTypes/Group` },
    },
  ];
}

/**
 * The attributes actually honoured, and no more.
 *
 * Publishing the full core schema would advertise `title`, `addresses`,
 * `phoneNumbers` and a dozen others this server drops on the floor, and a
 * client mapping to them would believe it had provisioned data that went
 * nowhere. What is listed here is exactly what a filter, a sort, a PUT and a
 * PATCH accept; anything else is refused by each of them.
 */
function schemas(base: string) {
  return [
    {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'],
      id: SCIM_USER_SCHEMA,
      name: 'User',
      description: 'An account in Syntra.',
      attributes: [
        attribute('userName', 'string', 'The login.', {
          required: true,
          uniqueness: 'server',
        }),
        attribute('externalId', 'string', 'Stored as the source anchor, and correlated on.', {
          caseExact: true,
        }),
        attribute('displayName', 'string', 'Shown in the console.'),
        attribute('active', 'boolean', 'False deactivates the account.'),
        attribute(
          'emails',
          'complex',
          'One address is stored. It is returned as the primary work address.',
          {
            multiValued: true,
            subAttributes: [
              attribute('value', 'string', 'The address.'),
              attribute('type', 'string', 'Always "work".', {
                canonicalValues: ['work'],
                mutability: 'readOnly',
              }),
              attribute('primary', 'boolean', 'Always true.', { mutability: 'readOnly' }),
            ],
          },
        ),
        attribute(
          'name',
          'complex',
          'Read when the account is created: a Person is linked when both names are present. Not stored on the account, so not returned, and a later change is accepted and ignored.',
          {
            mutability: 'writeOnly',
            returned: 'never',
            subAttributes: [
              attribute('givenName', 'string', 'Given name.', {
                mutability: 'writeOnly',
                returned: 'never',
              }),
              attribute('familyName', 'string', 'Family name.', {
                mutability: 'writeOnly',
                returned: 'never',
              }),
            ],
          },
        ),
      ],
      meta: { resourceType: 'Schema', location: `${base}/Schemas/${SCIM_USER_SCHEMA}` },
    },
    {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'],
      id: SCIM_GROUP_SCHEMA,
      name: 'Group',
      description: 'A group in Syntra.',
      attributes: [
        attribute('displayName', 'string', 'The group name.', {
          required: true,
          uniqueness: 'server',
        }),
        attribute('externalId', 'string', 'Stored as the source anchor.', { caseExact: true }),
        attribute('members', 'complex', 'The users in the group.', {
          multiValued: true,
          subAttributes: [
            attribute('value', 'string', 'The id of a User.', { mutability: 'immutable' }),
            attribute('display', 'string', "The user's display name.", {
              mutability: 'readOnly',
            }),
            attribute('type', 'string', 'Always "User".', {
              canonicalValues: ['User'],
              mutability: 'readOnly',
            }),
            attribute('$ref', 'reference', 'The URI of the User.', {
              referenceTypes: ['User'],
              mutability: 'readOnly',
            }),
          ],
        }),
      ],
      meta: { resourceType: 'Schema', location: `${base}/Schemas/${SCIM_GROUP_SCHEMA}` },
    },
  ];
}

/**
 * What this server supports, and what it deliberately does not.
 *
 * NOT optional politeness. Entra reads `ServiceProviderConfig` before it will
 * provision at all, and a target that 404s here fails setup with a message
 * naming nothing useful — an integrator then spends an afternoon on a
 * credential that was never the problem.
 *
 * Every `supported` here is checked by a test against the behaviour it
 * describes, and `documentationUri` is where a client's administrator can
 * read the rest.
 */
export async function registerScimDiscovery(app: FastifyInstance): Promise<void> {
  app.get('/ServiceProviderConfig', async (request, reply) => {
    refuseFilter(request);
    const base = scimBaseUrl(request);
    return reply.type('application/scim+json').send({
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
      documentationUri: 'https://github.com/ssan9876/syntra/blob/main/docs/configure.md',
      patch: { supported: true },
      // Each operation runs as its own request, so a bulk request can do
      // nothing its token could not do one request at a time.
      bulk: {
        supported: true,
        maxOperations: SCIM_BULK_MAX_OPERATIONS,
        maxPayloadSize: SCIM_BULK_MAX_PAYLOAD_SIZE,
      },
      filter: { supported: true, maxResults: SCIM_MAX_RESULTS },
      /**
       * FALSE, and this is the one a client most needs to read.
       *
       * A `password` in a payload is accepted and ignored. Syntra's password
       * rules -- the tenant floor, ageing, renewal, upstream write-back -- live
       * in `authorize()` and the password services, and a provisioning
       * protocol is not the place to route around them.
       */
      changePassword: { supported: false },
      sort: { supported: true },
      etag: { supported: true },
      authenticationSchemes: [
        {
          type: 'oauthbearertoken',
          name: 'Bearer token',
          description:
            'A Syntra machine token, issued against a service account holding directory.write. Note that DELETE deactivates an account rather than removing it: this directory keeps the record of who had what and why it changed.',
          primary: true,
        },
      ],
      meta: { resourceType: 'ServiceProviderConfig', location: `${base}/ServiceProviderConfig` },
    });
  });

  app.get('/ResourceTypes', async (request, reply) => {
    refuseFilter(request);
    return reply.type('application/scim+json').send(list(resourceTypes(scimBaseUrl(request))));
  });

  app.get('/ResourceTypes/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const found = resourceTypes(scimBaseUrl(request)).find((type) => type.id === id);
    if (found === undefined) throw new ScimError(404, null, `No resource type ${id}`);
    return reply.type('application/scim+json').send(found);
  });

  app.get('/Schemas', async (request, reply) => {
    refuseFilter(request);
    return reply.type('application/scim+json').send(list(schemas(scimBaseUrl(request))));
  });

  app.get('/Schemas/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const found = schemas(scimBaseUrl(request)).find((schema) => schema.id === id);
    if (found === undefined) throw new ScimError(404, null, `No schema ${id}`);
    return reply.type('application/scim+json').send(found);
  });
}
