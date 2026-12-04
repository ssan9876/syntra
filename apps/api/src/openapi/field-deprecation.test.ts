import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { DEPRECATED_DURATION_FIELDS } from '@syntra/contracts';
import {
  announceDeprecatedFields,
  deprecatedFieldsIn,
  fieldDeprecationHeaders,
} from './deprecation.js';

describe('deprecated request fields', () => {
  it('finds only the deprecated fields a body carries', () => {
    expect(
      deprecatedFieldsIn({ requestedDurationDays: 2, productId: 'x' }, DEPRECATED_DURATION_FIELDS).map(
        (f) => f.field,
      ),
    ).toEqual(['requestedDurationDays']);
    expect(deprecatedFieldsIn({ requestedDurationHours: 4 }, DEPRECATED_DURATION_FIELDS)).toEqual([]);
    expect(deprecatedFieldsIn(null, DEPRECATED_DURATION_FIELDS)).toEqual([]);
    expect(deprecatedFieldsIn([1], DEPRECATED_DURATION_FIELDS)).toEqual([]);
  });

  it('answers with the RFC 9745 and 8594 headers and names the field', () => {
    const used = deprecatedFieldsIn({ maxDurationDays: 30 }, DEPRECATED_DURATION_FIELDS);
    expect(fieldDeprecationHeaders(used)).toEqual({
      deprecation: `@${Date.UTC(2026, 11, 4) / 1000}`,
      sunset: 'Fri, 04 Jun 2027 00:00:00 GMT',
      'x-syntra-deprecated-fields': 'maxDurationDays; use maxDurationMinutes',
    });
    expect(fieldDeprecationHeaders([])).toEqual({});
  });

  it('sets them on the reply, including a refusal, and not otherwise', async () => {
    const app = Fastify({ logger: false });
    app.post('/probe', async (request, reply) => {
      announceDeprecatedFields(reply, request.body, DEPRECATED_DURATION_FIELDS);
      return reply.status(422).send({ refused: true });
    });
    await app.ready();
    const old = await app.inject({ method: 'POST', url: '/probe', payload: { durationDays: 1 } });
    expect(old.statusCode).toBe(422);
    expect(old.headers.sunset).toBe('Fri, 04 Jun 2027 00:00:00 GMT');
    const current = await app.inject({ method: 'POST', url: '/probe', payload: { durationHours: 1 } });
    expect(current.headers.deprecation).toBeUndefined();
    await app.close();
  });
});
