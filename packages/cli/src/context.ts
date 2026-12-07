import type { ParseArgsOptionsConfig } from 'node:util';
import { ApiClient } from './client.js';
import { isCleartextRemote, resolveSettings, type ConnectionFlags, type Settings } from './config.js';
import { CliError, EXIT, UsageError, type ExitCode } from './errors.js';
import type { Io } from './io.js';

export type Values = Record<string, string | boolean | string[] | boolean[] | undefined>;

export interface Context {
  io: Io;
  /** `--json`: machine-readable output on stdout, nothing else there. */
  json: boolean;
  verbose: boolean;
  connection: ConnectionFlags;
  out(text: string): void;
  /** Progress and notes, on stderr so `--json` output stays clean. */
  note(text: string): void;
  settings(): Settings;
  client(): ApiClient;
  /** `--timeout` for a request, in milliseconds. */
  requestTimeoutMs: number;
}

export interface Command {
  /** The words that name it: `['runs', 'apply']`. */
  words: string[];
  summary: string;
  /** Everything after the words, for the help text: `<run-id> --target <target> [--yes]`. */
  usage: string;
  options?: ParseArgsOptionsConfig;
  /** Calls the API, so a server and token must be configured. */
  online: boolean;
  run(ctx: Context, values: Values, positionals: string[]): Promise<ExitCode | void>;
}

export function createContext(
  io: Io,
  flags: { json: boolean; verbose: boolean; connection: ConnectionFlags; requestTimeoutMs: number },
): Context {
  let settings: Settings | null = null;
  let client: ApiClient | null = null;
  const ctx: Context = {
    io,
    json: flags.json,
    verbose: flags.verbose,
    connection: flags.connection,
    requestTimeoutMs: flags.requestTimeoutMs,
    out: (text) => io.stdout(text),
    note: (text) => io.stderr(text.endsWith('\n') ? text : `${text}\n`),
    settings() {
      settings ??= resolveSettings(io, flags.connection);
      return settings;
    },
    client() {
      if (client) return client;
      const current = ctx.settings();
      if (current.url === null) {
        throw new UsageError('No server configured. Run syntra login, or set SYNTRA_URL or --url.');
      }
      if (current.token === null) {
        throw new UsageError(`No token for ${current.url}. Run syntra login, or set SYNTRA_TOKEN or --token-file.`);
      }
      client = connect(ctx, current.url, current.token, current.caFile);
      return client;
    },
  };
  return ctx;
}

/** A client for a URL and token, with the CA file and tracing the flags chose. */
export function connect(ctx: Context, url: string, token: string, caFile: string | null): ApiClient {
  if (isCleartextRemote(url)) {
    ctx.note(`Warning: ${url} is not https. The token is sent unencrypted.`);
  }
  let ca: string | undefined;
  if (caFile !== null) {
    try {
      ca = ctx.io.readFile(caFile);
    } catch {
      throw new UsageError(`CA file ${caFile} could not be read.`);
    }
    if (!ca.includes('-----BEGIN CERTIFICATE-----')) {
      throw new UsageError(`CA file ${caFile} holds no PEM certificate.`);
    }
  }
  return new ApiClient({
    baseUrl: url,
    token,
    transport: ctx.io.transport({ timeoutMs: ctx.requestTimeoutMs, ...(ca === undefined ? {} : { ca }) }),
    trace: ctx.verbose ? (line) => ctx.note(line) : null,
    now: () => ctx.io.now(),
  });
}

/** Asks a person to type `expected` before something changes. */
export async function confirmTyped(ctx: Context, question: string, expected: string, yes: boolean): Promise<void> {
  if (yes) return;
  if (!ctx.io.interactive) {
    throw new UsageError(`${question} Confirmation needed and there is no terminal to ask on. Run again with --yes.`);
  }
  const answer = await ctx.io.readLine(`${question} Type ${expected} to confirm: `);
  if (answer !== expected) {
    throw new CliError('Not confirmed. Nothing was changed.', EXIT.failed);
  }
}

export const OK = EXIT.ok;
