import { describe, expect, it } from 'vitest';
import type { PrivilegedChangeRequestRow } from '@syntra/core';
import { changeRequestStatusResponse } from '@syntra/contracts';
import { changeRequestLink, presentChangeRequestStatus } from './privileged-changes.js';

/** No database: what a requester reads back about its own held change. */

const NOW = new Date('2026-12-04T12:00:00.000Z');

const row = (over: Partial<PrivilegedChangeRequestRow> = {}): PrivilegedChangeRequestRow => ({
  id: '22222222-2222-4222-8222-222222222222',
  tenantId: '33333333-3333-4333-8333-333333333333',
  changeClass: 'webhook_endpoint',
  operation: 'notify.webhook_create',
  targetType: 'WebhookEndpoint',
  targetId: null,
  summary: 'Create webhook "Ticketing"',
  proposed: { name: 'Ticketing', url: 'https://hooks.example.com' },
  baseRevision: 'rev',
  reason: 'Ticket CHG-1',
  status: 'pending',
  requestedByUserId: '44444444-4444-4444-8444-444444444444',
  requestedAt: new Date('2026-12-04T10:00:00.000Z'),
  expiresAt: new Date('2026-12-07T10:00:00.000Z'),
  decidedByUserId: null,
  decidedAt: null,
  deciderStepUpAt: null,
  decisionNote: null,
  closedReason: null,
  result: null,
  ...over,
});

describe('presentChangeRequestStatus', () => {
  it('answers in the published shape, without the proposed body', () => {
    const presented = presentChangeRequestStatus(row(), NOW);
    expect(changeRequestStatusResponse.strict().parse(presented)).toMatchObject({ status: 'pending', objectId: null });
    expect(presented).not.toHaveProperty('proposed');
    expect(presented).not.toHaveProperty('reason');
  });

  it('reads a pending request past its window as expired', () => {
    expect(presentChangeRequestStatus(row({ expiresAt: new Date('2026-12-04T11:00:00.000Z') }), NOW).status).toBe(
      'expired',
    );
  });

  it('gives the created object id once applied, and the changed one for an update', () => {
    const endpointId = '55555555-5555-4555-8555-555555555555';
    expect(
      presentChangeRequestStatus(row({ status: 'applied', result: { endpointId } }), NOW).objectId,
    ).toBe(endpointId);
    expect(
      presentChangeRequestStatus(row({ status: 'applied', targetId: endpointId, result: { endpointId } }), NOW).objectId,
    ).toBe(endpointId);
    expect(presentChangeRequestStatus(row({ status: 'rejected', result: { endpointId } }), NOW).objectId).toBeNull();
  });

  it('links to the requester read', () => {
    expect(changeRequestLink('abc')).toBe('/api/admin/change-requests/abc');
  });
});
