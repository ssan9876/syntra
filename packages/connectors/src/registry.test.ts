import { describe, expect, it } from 'vitest';
import {
  TARGET_CONNECTOR_TYPES,
  targetConnectorFor,
  targetConfigSchemaFor,
  UnknownTargetConnectorTypeError,
} from './registry.js';
import { adTargetConnector } from './ad/connector.js';
import { scimTargetConnector } from './scim/connector.js';
import { adTargetConfigSchema } from './ad/config.js';
import { scim2TargetConfigSchema } from './scim/config.js';
import { httpTargetConnector } from './http/connector.js';
import { httpTargetConfigSchema } from './http/document.js';
import { entraTargetConnector } from './entra/connector.js';
import { entraTargetConfigSchema } from './entra/config.js';
import { safeWrite } from './safe-write.js';

describe('registry', () => {
  it('lists every connector type', () => {
    expect(TARGET_CONNECTOR_TYPES).toEqual(['activeDirectory', 'scim2', 'httpJson', 'entraId', 'remote']);
  });

  it('resolves activeDirectory to the AD connector and config schema', () => {
    expect(targetConnectorFor('activeDirectory').read).toBe(adTargetConnector.read);
    expect(targetConfigSchemaFor('activeDirectory')).toBe(adTargetConfigSchema);
  });

  it('resolves scim2 to the SCIM connector and config schema', () => {
    expect(targetConnectorFor('scim2').read).toBe(scimTargetConnector.read);
    expect(targetConfigSchemaFor('scim2')).toBe(scim2TargetConfigSchema);
  });

  it('resolves httpJson to the declarative connector and config schema', () => {
    expect(targetConnectorFor('httpJson').read).toBe(httpTargetConnector.read);
    expect(targetConfigSchemaFor('httpJson')).toBe(httpTargetConfigSchema);
  });

  it('resolves entraId to the native Graph connector and config schema', () => {
    expect(targetConnectorFor('entraId').read).toBe(entraTargetConnector.read);
    expect(targetConfigSchemaFor('entraId')).toBe(entraTargetConfigSchema);
  });

  it('has a schema and a connector for every declared type', () => {
    // The two records are hand-maintained and separate, so a type added to
    // one and not the other compiles and then throws at the first run against
    // it. Asserted rather than trusted.
    for (const type of TARGET_CONNECTOR_TYPES) {
      expect(targetConnectorFor(type)).toBeDefined();
      expect(targetConfigSchemaFor(type)).toBeDefined();
    }
  });

  it('has every connector declare whether it places accounts in containers', () => {
    // Declared, never inferred from an empty container list: that inference
    // is what dropped every person on a flat target as `container_missing`.
    expect(adTargetConnector.placesAccountsInContainers({} as never)).toBe(true);
    expect(entraTargetConnector.placesAccountsInContainers({} as never)).toBe(false);
    expect(scimTargetConnector.placesAccountsInContainers({} as never)).toBe(false);
    for (const type of TARGET_CONNECTOR_TYPES) {
      expect(typeof targetConnectorFor(type).placesAccountsInContainers).toBe('function');
    }
  });

  it('returns a thrown write as a transient failure for every type', async () => {
    // `null` makes every connector's config normalisation throw before any
    // network call: the throw is what is under test, not its cause.
    const op = {
      op: 'update_account' as const,
      actionId: 'a-1',
      anchor: 'x',
      attributes: { displayName: ['Jane'] },
    };
    for (const type of TARGET_CONNECTOR_TYPES) {
      const result = await targetConnectorFor(type).write(null as never, op);
      expect(result.ok, type).toBe(false);
      expect(['transient', 'rejected'], type).toContain(result.failure);
    }
    expect((await targetConnectorFor('httpJson').write(null as never, op)).failure).toBe('transient');
  });

  it('scrubs a thrown write message and classifies it transient', async () => {
    const throwing: typeof httpTargetConnector = {
      ...httpTargetConnector,
      write: async () => {
        throw new Error('https://api.example.com/users?api_key=hunter2hunter2 did not answer in time');
      },
    };
    const result = await safeWrite(throwing).write(null as never, {
      op: 'enable_account',
      actionId: 'a-1',
      anchor: 'x',
    });
    expect(result).toEqual({
      ok: false,
      failure: 'transient',
      message: expect.stringContaining('did not answer in time') as unknown as string,
    });
    expect(result.message).not.toContain('hunter2');
  });

  it('refuses a type nothing implements, by name', () => {
    expect(() => targetConnectorFor('okta')).toThrow(UnknownTargetConnectorTypeError);
    expect(() => targetConnectorFor('okta')).toThrow(/okta/);
  });
});
