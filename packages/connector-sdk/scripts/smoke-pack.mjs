// Packs the SDK as it would be published, installs the tarball into an empty
// project, and imports it there: every entry point, the JSON Schema and the
// certification CLI. Fails on the first thing a consumer would hit.
//
//   pnpm --filter @syntra/connector-sdk smoke:pack
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = fileURLToPath(new URL('..', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'connector-sdk-smoke-'));

// pnpm, npm and npx are `.cmd` files on Windows, which need a shell.
const shell = process.platform === 'win32';
const quoted = (arg) => (shell && /[\s"]/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg);

const run = (command, args, cwd) => {
  console.log(`$ ${command} ${args.join(' ')}`);
  return execFileSync(command, args.map(quoted), {
    cwd,
    stdio: ['ignore', 'pipe', 'inherit'],
    shell,
    encoding: 'utf8',
  });
};

const check = `
const sdk = await import('@syntra/connector-sdk');
for (const name of ['createConnectorServer', 'certifyConnectorService', 'ConnectorClient', 'writeOperationSchema', 'serviceOptionsFromScenario']) {
  if (sdk[name] === undefined) throw new Error('@syntra/connector-sdk does not export ' + name);
}
const example = await import('@syntra/connector-sdk/example');
if (typeof example.createInMemoryConnector !== 'function') {
  throw new Error('@syntra/connector-sdk/example does not export createInMemoryConnector');
}
const { createRequire } = await import('node:module');
const schema = createRequire(import.meta.url)('@syntra/connector-sdk/protocol.schema.json');
if (typeof schema !== 'object' || schema === null) throw new Error('protocol.schema.json did not load');
console.log('imports ok');
`;

try {
  run('pnpm', ['pack', '--pack-destination', work], packageDir);
  const tarball = readdirSync(work).find((name) => name.endsWith('.tgz'));
  if (!tarball) throw new Error(`pnpm pack wrote no tarball to ${work}`);

  const consumer = join(work, 'consumer');
  mkdirSync(consumer);
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }));
  run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', join(work, tarball)], consumer);

  writeFileSync(join(consumer, 'check.mjs'), check);
  execFileSync(process.execPath, ['check.mjs'], { cwd: consumer, stdio: 'inherit' });

  const help = run('npx', ['--no-install', 'syntra-connector-certify', '--help'], consumer);
  if (!help.startsWith('Usage: syntra-connector-certify')) {
    throw new Error(`syntra-connector-certify --help printed: ${help}`);
  }
  console.log('cli ok');
  console.log('smoke:pack passed');
} finally {
  rmSync(work, { recursive: true, force: true });
}
