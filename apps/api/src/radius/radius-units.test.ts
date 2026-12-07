import { describe, expect, it } from 'vitest';
import type { RadiusClientRoute } from '@syntra/core';
import { Attr } from '@syntra/protocols/radius';
import { encodeReplyAttribute } from './backend.js';
import { RadiusClientRegistry } from './client-registry.js';
import { RadiusConfigProblem, parseRadiusListenerConfig } from './config.js';

describe('parseRadiusListenerConfig', () => {
  it('defaults to UDP 1812 on every address, no health port, 600 a minute', () => {
    expect(parseRadiusListenerConfig({})).toEqual({
      host: '0.0.0.0',
      port: 1812,
      healthPort: null,
      limits: { perAddress: 600, perTenant: 6000 },
    });
  });

  it('reads the variables', () => {
    expect(
      parseRadiusListenerConfig({ RADIUS_PORT: '11812', RADIUS_HOST: '127.0.0.1', RADIUS_HEALTH_PORT: '11815', RADIUS_RATE_LIMIT_MAX: '50' }),
    ).toEqual({ host: '127.0.0.1', port: 11812, healthPort: 11815, limits: { perAddress: 50, perTenant: 500 } });
  });

  it.each([
    [{ RADIUS_PORT: 'off' }, 'RADIUS_PORT'],
    [{ RADIUS_PORT: '70000' }, 'RADIUS_PORT'],
    [{ RADIUS_HEALTH_PORT: 'x' }, 'RADIUS_HEALTH_PORT'],
    [{ RADIUS_RATE_LIMIT_MAX: '0' }, 'RADIUS_RATE_LIMIT_MAX'],
  ])('refuses %o', (env, variable) => {
    expect(() => parseRadiusListenerConfig(env)).toThrow(RadiusConfigProblem);
    try {
      parseRadiusListenerConfig(env);
    } catch (err) {
      expect((err as RadiusConfigProblem).variable).toBe(variable);
    }
  });
});

describe('encodeReplyAttribute', () => {
  it('sends text as text and timeouts as 32-bit integers', () => {
    expect(encodeReplyAttribute({ attribute: 'Class', value: 'staff' })).toEqual({ type: Attr.class, value: Buffer.from('staff') });
    expect(encodeReplyAttribute({ attribute: 'Filter-Id', value: 'vpn-users' })).toEqual({ type: Attr.filterId, value: Buffer.from('vpn-users') });
    expect(encodeReplyAttribute({ attribute: 'Session-Timeout', value: '3600' }).value).toEqual(Buffer.from([0, 0, 0x0e, 0x10]));
    expect(encodeReplyAttribute({ attribute: 'Idle-Timeout', value: '600' }).type).toBe(28);
  });
});

describe('RadiusClientRegistry', () => {
  const route = (over: Partial<RadiusClientRoute>): RadiusClientRoute => ({
    tenantId: 't',
    applicationId: 'a',
    clientId: 'c',
    name: 'vpn',
    address: '10.0.0.0/8',
    secretName: 's',
    secretSetAt: new Date(0),
    ...over,
  });

  it('orders matches most specific first, unseals a secret once, and skips a bad row', async () => {
    let unsealed = 0;
    const problems: string[] = [];
    const routes = [route({ clientId: 'wide' }), route({ clientId: 'narrow', address: '10.1.2.3/32' }), route({ clientId: 'bad', address: 'nope' })];
    const registry = new RadiusClientRegistry(
      async () => routes,
      async (r) => {
        unsealed += 1;
        return `secret-${r.clientId}`;
      },
      (r, cause) => problems.push(`${r.clientId}: ${cause}`),
      0,
      5_000,
      // A fixed clock: one load, whatever the machine's speed.
      () => 1_000,
    );
    const found = await registry.clientsFor('10.1.2.3');
    expect(found.map((m) => m.client.clientId)).toEqual(['narrow', 'wide']);
    expect(found[0]!.secret.toString()).toBe('secret-narrow');
    await registry.clientsFor('10.9.9.9');
    expect(unsealed).toBe(2);
    expect(problems).toEqual(['bad: stored address is not an address or range']);
    expect(await registry.clientsFor('192.0.2.1')).toEqual([]);
  });
});
