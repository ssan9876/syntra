import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { CLI_VERSION } from './client.js';
import { createContext, type Command, type Values } from './context.js';
import { ApiError, CliError, EXIT, UsageError, type ExitCode } from './errors.js';
import { API_CONTRACT_VERSION } from './generated/api.js';
import type { Io } from './io.js';
import { apiCommand } from './commands/api.js';
import { loginCommand, logoutCommand, whoamiCommand } from './commands/auth.js';
import { changesListCommand, changesShowCommand, changesWaitCommand } from './commands/changes.js';
import {
  accountsCommand,
  applicationsCommand,
  groupsCommand,
  incidentsCommand,
  peopleCommand,
  sourcesCommand,
  targetsCommand,
  workCommand,
} from './commands/lists.js';
import { runsApplyCommand, runsCancelCommand, runsListCommand, runsShowCommand, runsStartCommand } from './commands/runs.js';
import { syncApplyCommand, syncCancelCommand, syncListCommand, syncShowCommand, syncStartCommand } from './commands/sync.js';
import { writesResumeCommand, writesStopCommand } from './commands/writes.js';

export const COMMANDS: readonly Command[] = [
  loginCommand,
  logoutCommand,
  whoamiCommand,
  peopleCommand,
  accountsCommand,
  groupsCommand,
  applicationsCommand,
  targetsCommand,
  sourcesCommand,
  incidentsCommand,
  workCommand,
  runsListCommand,
  runsShowCommand,
  runsStartCommand,
  runsApplyCommand,
  runsCancelCommand,
  syncListCommand,
  syncShowCommand,
  syncStartCommand,
  syncApplyCommand,
  syncCancelCommand,
  writesStopCommand,
  writesResumeCommand,
  changesListCommand,
  changesShowCommand,
  changesWaitCommand,
  apiCommand,
];

/** Options every command takes. */
const GLOBAL_OPTIONS: ParseArgsOptionsConfig = {
  url: { type: 'string' },
  'token-file': { type: 'string' },
  'ca-file': { type: 'string' },
  profile: { type: 'string' },
  json: { type: 'boolean' },
  verbose: { type: 'boolean', short: 'v' },
  'request-timeout': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
};

/** A group name alone runs its `list`: `syntra runs --target x` is `syntra runs list --target x`. */
const GROUPS = ['runs', 'sync', 'change-requests'];

function findCommand(positionals: string[]): { command: Command; rest: string[] } | null {
  for (const command of COMMANDS) {
    if (command.words.every((word, index) => positionals[index] === word)) {
      return { command, rest: positionals.slice(command.words.length) };
    }
  }
  const [group] = positionals;
  if (positionals.length === 1 && group !== undefined && GROUPS.includes(group)) {
    const list = COMMANDS.find((c) => c.words[0] === group && c.words[1] === 'list');
    if (list) return { command: list, rest: [] };
  }
  return null;
}

function usageLine(command: Command): string {
  return `syntra ${command.words.join(' ')} ${command.usage}`.trimEnd();
}

export function helpText(): string {
  const width = Math.max(...COMMANDS.map((command) => command.words.join(' ').length));
  return [
    `syntra ${CLI_VERSION}: the Syntra administration API from the command line (API contract ${API_CONTRACT_VERSION}).`,
    '',
    'Usage: syntra <command> [options]',
    '',
    'Commands:',
    ...COMMANDS.map((command) => `  ${command.words.join(' ').padEnd(width)}  ${command.summary}`),
    '',
    'Options for every command:',
    '  --url <url>              Server address. Also SYNTRA_URL, or the profile.',
    '  --token-file <path>      Read the API token from a file. Also SYNTRA_TOKEN, or the profile.',
    '  --ca-file <path>         Trust this CA certificate (PEM) as well as the public ones. Also SYNTRA_CA_FILE.',
    '  --profile <name>         Profile in the config file. Also SYNTRA_PROFILE. Default: default.',
    '  --json                   Print the answer as JSON.',
    '  -v, --verbose            Print each request, its status and the request id, on stderr.',
    '  --request-timeout <30s>  Give up on one request after this long.',
    '',
    'Exit codes: 0 done, 1 failed, 2 usage, 3 refused by the API, 4 waiting for review or approval,',
    '5 server or network error.',
    '',
    'syntra <command> --help shows one command.',
    '',
  ].join('\n');
}

function commandHelp(command: Command): string {
  return `${command.summary}.\n\nUsage: ${usageLine(command)}\n\nsyntra --help lists the options every command takes.\n`;
}

/**
 * The token is never an argument. Said before parsing, so the value after
 * `--token` is not echoed back in a parse error either.
 */
function refuseTokenArgument(argv: readonly string[]): void {
  if (argv.some((arg) => arg === '--token' || arg.startsWith('--token='))) {
    throw new UsageError(
      '--token is not accepted: a token on the command line is kept in shell history. Use syntra login, SYNTRA_TOKEN or --token-file.',
    );
  }
  if (argv.some((arg) => arg.startsWith('syntra_pat_'))) {
    throw new UsageError('An API token was passed as an argument. It is not used. Revoke it if this shell keeps history, then use syntra login.');
  }
}

function allOptions(): ParseArgsOptionsConfig {
  const options: ParseArgsOptionsConfig = { ...GLOBAL_OPTIONS };
  for (const command of COMMANDS) Object.assign(options, command.options ?? {});
  return options;
}

/** Runs one command line and answers its exit code. Never throws. */
export async function run(argv: readonly string[], io: Io): Promise<ExitCode> {
  let verbose = argv.includes('--verbose') || argv.includes('-v');
  try {
    refuseTokenArgument(argv);
    // First pass: find the command among the words, whatever its options.
    const loose = parseArgs({ args: [...argv], options: allOptions(), strict: false, allowPositionals: true });
    if (loose.values.version === true) {
      io.stdout(`syntra ${CLI_VERSION} (API contract ${API_CONTRACT_VERSION})\n`);
      return EXIT.ok;
    }
    if (loose.positionals.length === 0) {
      io.stdout(helpText());
      return loose.values.help === true ? EXIT.ok : EXIT.usage;
    }
    const found = findCommand(loose.positionals);
    if (!found) throw new UsageError(`Unknown command "${loose.positionals.join(' ')}". Run syntra --help.`);
    const { command } = found;

    // Second pass: strictly, with this command's options only.
    let parsed: { values: Values; positionals: string[] };
    try {
      parsed = parseArgs({
        args: [...argv],
        options: { ...GLOBAL_OPTIONS, ...(command.options ?? {}) },
        strict: true,
        allowPositionals: true,
      }) as { values: Values; positionals: string[] };
    } catch (error) {
      // Node's own sentence, without its advice about `--`.
      const said = (error as Error).message.split('\n')[0]!.replace(/\. To specify a positional.*$/, '');
      throw new UsageError(`${said.endsWith('.') ? said : `${said}.`}\nUsage: ${usageLine(command)}`);
    }
    const { values } = parsed;
    if (values.help === true) {
      io.stdout(commandHelp(command));
      return EXIT.ok;
    }
    verbose = values.verbose === true;
    const rest = parsed.positionals.slice(command.words.length);

    const requestTimeoutMs = parseTimeout(values['request-timeout']);
    const ctx = createContext(io, {
      json: values.json === true,
      verbose,
      requestTimeoutMs,
      connection: {
        url: values.url as string | undefined,
        tokenFile: values['token-file'] as string | undefined,
        caFile: values['ca-file'] as string | undefined,
        profile: values.profile as string | undefined,
      },
    });
    return (await command.run(ctx, values, rest)) ?? EXIT.ok;
  } catch (error) {
    return report(io, error, verbose);
  }
}

function parseTimeout(value: unknown): number {
  if (value === undefined) return 30_000;
  const match = /^(\d+)(s|m)?$/.exec(String(value));
  if (!match || Number(match[1]) === 0) throw new UsageError(`--request-timeout must be a duration such as 30s or 2m, not "${String(value)}".`);
  return Number(match[1]) * (match[2] === 'm' ? 60_000 : 1000);
}

/**
 * The error as the API said it -- title, then detail -- and its exit code.
 * `--verbose` adds the method, path, status and request id.
 */
function report(io: Io, error: unknown, verbose: boolean): ExitCode {
  if (error instanceof ApiError && error.problem.status === 401) {
    io.stderr('Token not accepted: it is revoked, expired, or from another tenant. Run syntra login with a new token.\n');
    if (verbose && error.verboseDetail) io.stderr(`${error.verboseDetail}\n`);
    return EXIT.refused;
  }
  if (error instanceof CliError) {
    io.stderr(`${error.message}\n`);
    if (verbose && error.verboseDetail) io.stderr(`${error.verboseDetail}\n`);
    return error.code;
  }
  const message = error instanceof Error ? error.message : String(error);
  io.stderr(`${message}\n`);
  return EXIT.failed;
}
