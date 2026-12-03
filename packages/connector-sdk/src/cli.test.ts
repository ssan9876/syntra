import { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { runCertifyCli, type CliIo } from './cli.js';
import { createInMemoryConnector } from './example/in-memory.js';
import { serviceOptionsFromScenario } from './scenario.js';
import { createConnectorServer } from './server.js';

const SECRET = 'example-shared-secret-0123456789abcdef';
let server: Server | undefined;

afterEach(async () => {
  if (server) await new Promise((r) => server!.close(r));
  server = undefined;
});

async function serveExample(): Promise<string> {
  const { connector } = createInMemoryConnector({
    entitlements: [{ id: 'staff', type: 'group', displayName: 'Staff' }],
  });
  server = createConnectorServer({ connector, secrets: SECRET });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const scenario = {
  create: {
    correlationKey: 'cert.user',
    attributes: { displayName: ['Certification User'] },
    initialPassword: 'Initial-Passw0rd!',
  },
  update: { attributes: { displayName: ['Updated'] } },
  disable: {},
  entitlement: { id: 'staff' },
  renameTo: 'cert.user2',
};

function io(files: Record<string, string>, env: Record<string, string> = { CONNECTOR_SECRET: SECRET }) {
  const out: string[] = [];
  const err: string[] = [];
  const handle: CliIo = {
    env,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    readText: async (path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`ENOENT: no such file, open '${path}'`);
      return text;
    },
  };
  return { handle, out, err };
}

const args = (url: string, file: string) => ['--url', url, '--secret-env', 'CONNECTOR_SECRET', '--scenario', file];

describe('syntra-connector-certify', () => {
  it('certifies the example connector from a scenario file', async () => {
    const url = await serveExample();
    const { handle, out, err } = io({ 'scenario.json': JSON.stringify(scenario) });
    const code = await runCertifyCli(args(url, 'scenario.json'), handle);
    expect(err).toEqual([]);
    expect(code).toBe(0);
    expect(out[0]).toMatch(/^Certified "In-memory example": \d+ checks passed\.$/);
    expect(out).toContain('  ok  archive-read-back');
  });

  it('exits 1 naming the check that failed', async () => {
    const url = await serveExample();
    const { renameTo: _, ...withoutRename } = scenario;
    const { handle, err } = io({ 's.json': JSON.stringify(withoutRename) });
    expect(await runCertifyCli(args(url, 's.json'), handle)).toBe(1);
    expect(err).toEqual([
      'Certification failed: the service declares rename_account: give renameTo, a login the account may be renamed to',
    ]);
  });

  it('exits 2 for a missing argument, an unset variable or an unreadable scenario', async () => {
    const missing = io({});
    expect(await runCertifyCli(['--url', 'http://x'], missing.handle)).toBe(2);
    expect(missing.err[0]).toMatch(/^--url, --secret-env and --scenario are required\./);

    const unset = io({ 's.json': '{}' }, {});
    expect(await runCertifyCli(args('http://x', 's.json'), unset.handle)).toBe(2);
    expect(unset.err).toEqual(['Environment variable CONNECTOR_SECRET is not set.']);

    const absent = io({});
    expect(await runCertifyCli(args('http://x', 'nope.json'), absent.handle)).toBe(2);
    expect(absent.err[0]).toMatch(/^Scenario nope\.json was not read: ENOENT/);
  });

  it('exits 2 for a scenario that does not match the schema', async () => {
    const invalid = io({ 's.json': '{"create":{}}' });
    expect(await runCertifyCli(args('http://x', 's.json'), invalid.handle)).toBe(2);
    expect(invalid.err[0]).toMatch(/^Scenario s\.json: invalid: create\.correlationKey: /);
  });
});

describe('serviceOptionsFromScenario', () => {
  it('gives every action an id unique to the run unless the file names one', () => {
    const options = serviceOptionsFromScenario(
      { ...scenario, create: { ...scenario.create, actionId: 'fixed-create' } },
      { baseUrl: 'http://x', secret: SECRET, runId: 'r1' },
    );
    expect(options.create.actionId).toBe('fixed-create');
    expect(options.update?.('a').actionId).toBe('certify-r1-update');
    expect(options.entitlement?.grant('a')).toEqual({
      op: 'grant_entitlement',
      actionId: 'certify-r1-grant',
      anchor: 'a',
      entitlementId: 'staff',
    });
    expect(options.disable?.('a').reason).toBe('certification');
  });
});
