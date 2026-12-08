import Fastify from 'fastify';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { checkResponses, responseIssues, takeResponseViolations } from './conformance.js';
import { describeAdminRoutes } from './describe.js';

const role = z.object({
  id: z.string().uuid(),
  name: z.string(),
  description: z.string().nullable(),
  createdAt: z.string().datetime(),
  grants: z.array(z.object({ permission: z.string(), scope: z.string().optional() })),
});

const answer = {
  id: '3f0c8a0e-5b0a-4b55-9a53-3a8f6c2d9b11',
  name: 'Helpdesk',
  description: null,
  createdAt: '2026-12-07T10:00:00.000Z',
  grants: [{ permission: 'users.read' }],
};

describe('responseIssues', () => {
  it('passes an answer the schema describes', () => {
    expect(responseIssues(role, answer)).toEqual([]);
  });

  it('names a member the schema does not have, at any depth', () => {
    expect(responseIssues(role, { ...answer, tenantId: 'x' })).toEqual(['(body): not in the schema: tenantId']);
    expect(
      responseIssues(role, { ...answer, grants: [{ permission: 'users.read' }, { permission: 'x', inherited: true }] }),
    ).toEqual(['grants[1]: not in the schema: inherited']);
  });

  it('names a missing member and a wrong type', () => {
    const { name: _name, ...withoutName } = answer;
    expect(responseIssues(role, withoutName)[0]).toMatch(/^name: /);
    expect(responseIssues(role, { ...answer, createdAt: 'yesterday' })[0]).toMatch(/^createdAt: /);
    expect(responseIssues(role, { ...answer, description: undefined })[0]).toMatch(/^description: /);
  });

  it('keeps a record and a catchall open', () => {
    const counts = z.object({ byStatus: z.record(z.string(), z.number().int()), extra: z.object({}).catchall(z.string()) });
    expect(responseIssues(counts, { byStatus: { active: 2, disabled: 1 }, extra: { a: 'b' } })).toEqual([]);
    expect(responseIssues(counts, { byStatus: { active: 'two' }, extra: {} })[0]).toMatch(/^byStatus\.active: /);
  });

  it('checks every branch of a union strictly', () => {
    const either = z.union([z.object({ kind: z.literal('a'), a: z.string() }), z.object({ kind: z.literal('b') })]);
    expect(responseIssues(either, { kind: 'b' })).toEqual([]);
    expect(responseIssues(either, { kind: 'b', a: 'x' })).not.toEqual([]);
  });
});

describe('checkResponses', () => {
  async function appAnswering(body: unknown, status = 200) {
    const app = Fastify();
    checkResponses(app, describeAdminRoutes('Roles', { 'GET /roles/:id': { summary: 'Get a role', response: role } }));
    await app.register(async (admin) => {
      admin.get('/roles/:id', async (_request, reply) => reply.code(status).send(body));
      admin.get('/other', async () => ({ anything: true }));
    }, { prefix: '/api/admin' });
    return app;
  }

  it('records nothing for an answer that matches, or for a route with no schema', async () => {
    const app = await appAnswering(answer);
    await app.inject({ method: 'GET', url: '/api/admin/roles/1' });
    await app.inject({ method: 'GET', url: '/api/admin/other' });
    expect(takeResponseViolations()).toEqual([]);
  });

  it('records the route and the member when the answer does not match', async () => {
    const app = await appAnswering({ ...answer, secret: 'x' });
    await app.inject({ method: 'GET', url: '/api/admin/roles/1' });
    expect(takeResponseViolations()).toEqual([
      { route: 'GET /api/admin/roles/:id', issues: ['(body): not in the schema: secret'] },
    ]);
    // Taken: the next test starts clean.
    expect(takeResponseViolations()).toEqual([]);
  });

  it('leaves a status the schema does not describe alone', async () => {
    const app = await appAnswering({ type: 'about:blank', title: 'Not found' }, 404);
    await app.inject({ method: 'GET', url: '/api/admin/roles/1' });
    expect(takeResponseViolations()).toEqual([]);
  });
});
