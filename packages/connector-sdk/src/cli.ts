#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { certifyConnectorService } from './certification.js';
import { serviceOptionsFromScenario } from './scenario.js';

/**
 * `syntra-connector-certify --url <service> --secret-env <VAR> --scenario <file.json>`
 *
 * Certifies a running connector service against a disposable system. The
 * secret is read from an environment variable, never from an argument, so it
 * stays out of shell history and process listings.
 */

const USAGE = `Usage: syntra-connector-certify --url <service URL> --secret-env <variable> --scenario <file.json>

  --url         The running service, e.g. http://127.0.0.1:8080
  --secret-env  The environment variable holding the shared secret
  --scenario    The scenario file (see docs/connector-sdk.md)

Point it at a disposable system: it creates, changes, renames, disables and archives an account.`;

export interface CliIo {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  readText: (path: string) => Promise<string>;
}

/** Runs the CLI; answers the exit code. */
export async function runCertifyCli(argv: string[], io: CliIo): Promise<number> {
  let values: { url?: string; 'secret-env'?: string; scenario?: string; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        url: { type: 'string' },
        'secret-env': { type: 'string' },
        scenario: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
    }));
  } catch (cause) {
    io.err(`${cause instanceof Error ? cause.message : String(cause)}\n\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    io.out(USAGE);
    return 0;
  }
  if (!values.url || !values['secret-env'] || !values.scenario) {
    io.err(`--url, --secret-env and --scenario are required.\n\n${USAGE}`);
    return 2;
  }

  const secret = io.env[values['secret-env']];
  if (!secret) {
    io.err(`Environment variable ${values['secret-env']} is not set.`);
    return 2;
  }

  let file: unknown;
  try {
    file = JSON.parse(await io.readText(values.scenario));
  } catch (cause) {
    io.err(`Scenario ${values.scenario} was not read: ${cause instanceof Error ? cause.message : String(cause)}`);
    return 2;
  }

  let options: ReturnType<typeof serviceOptionsFromScenario>;
  try {
    options = serviceOptionsFromScenario(file, { baseUrl: values.url, secret });
  } catch (cause) {
    io.err(`Scenario ${values.scenario}: ${cause instanceof Error ? cause.message : String(cause)}`);
    return 2;
  }

  try {
    const report = await certifyConnectorService(options);
    io.out(`Certified "${report.name}": ${report.checks.length} checks passed.`);
    for (const check of report.checks) io.out(`  ok  ${check}`);
    return 0;
  } catch (cause) {
    io.err(`Certification failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    return 1;
  }
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return /(?:^|[\\/])(?:cli\.(?:js|ts)|syntra-connector-certify)$/.test(entry);
})();

if (invokedDirectly) {
  process.exitCode = await runCertifyCli(process.argv.slice(2), {
    env: process.env,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    readText: (path) => readFile(path, 'utf8'),
  });
}
