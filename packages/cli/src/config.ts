import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CliError, EXIT, UsageError } from './errors.js';
import type { Io } from './io.js';

/**
 * Where the CLI finds its server and token: flags, then the environment, then
 * a profile in the user's configuration directory.
 *
 * The token is never accepted as a command-line argument. An argument is kept
 * in shell history and is visible to every user of the machine in the process
 * list, so `--token-file`, `SYNTRA_TOKEN` and `syntra login` are the only ways
 * in.
 */

export const TOKEN_PREFIX = 'syntra_pat_';

export interface Profile {
  url?: string;
  token?: string;
  caFile?: string;
}

export interface ConfigFile {
  version: 1;
  /** The profile used when neither `--profile` nor `SYNTRA_PROFILE` names one. */
  defaultProfile?: string;
  profiles: Record<string, Profile>;
}

export interface Settings {
  profileName: string;
  url: string | null;
  token: string | null;
  /** Where the token came from, for messages. Never the token itself. */
  tokenSource: '--token-file' | 'SYNTRA_TOKEN' | 'profile' | null;
  caFile: string | null;
}

export interface ConnectionFlags {
  url?: string | undefined;
  tokenFile?: string | undefined;
  caFile?: string | undefined;
  profile?: string | undefined;
}

/**
 * `$SYNTRA_CONFIG`, or `config.json` in `%APPDATA%\syntra` on Windows and
 * `$XDG_CONFIG_HOME/syntra` (default `~/.config/syntra`) elsewhere.
 */
export function configPath(io: Io): string {
  if (io.env.SYNTRA_CONFIG) return io.env.SYNTRA_CONFIG;
  if (io.platform === 'win32') {
    return join(io.env.APPDATA ?? join(io.homedir, 'AppData', 'Roaming'), 'syntra', 'config.json');
  }
  return join(io.env.XDG_CONFIG_HOME || join(io.homedir, '.config'), 'syntra', 'config.json');
}

export function readConfig(io: Io): ConfigFile {
  const path = configPath(io);
  if (!existsSync(path)) return { version: 1, profiles: {} };
  if (io.platform !== 'win32') {
    // As ssh does with a private key: a token file others can read is a
    // token others have, so it is refused rather than used.
    const mode = statSync(path).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new CliError(
        `Profile file ${path} is readable by other users (mode ${mode.toString(8)}). Run chmod 600 ${path}.`,
        EXIT.usage,
      );
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new CliError(`Profile file ${path} is not valid JSON. Fix or delete it, then run syntra login.`, EXIT.usage);
  }
  const file = parsed as Partial<ConfigFile>;
  if (typeof file !== 'object' || file === null || typeof file.profiles !== 'object' || file.profiles === null) {
    throw new CliError(`Profile file ${path} has no profiles. Fix or delete it, then run syntra login.`, EXIT.usage);
  }
  return { version: 1, profiles: file.profiles, ...(file.defaultProfile ? { defaultProfile: file.defaultProfile } : {}) };
}

/**
 * Written to a temporary file created with mode 600 and renamed over the old
 * one, in a directory with mode 700, so there is no moment at which the token
 * sits in a file with wider permissions. On Windows the file inherits the
 * ACL of the user's own `%APPDATA%`.
 */
export function writeConfig(io: Io, file: ConfigFile): string {
  const path = configPath(io);
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  if (io.platform !== 'win32') chmodSync(temporary, 0o600);
  renameSync(temporary, path);
  return path;
}

export function profileName(io: Io, flags: ConnectionFlags, file: ConfigFile): string {
  return flags.profile ?? io.env.SYNTRA_PROFILE ?? file.defaultProfile ?? 'default';
}

export function resolveSettings(io: Io, flags: ConnectionFlags): Settings {
  const file = readConfig(io);
  const name = profileName(io, flags, file);
  const profile = file.profiles[name] ?? {};
  if (flags.profile !== undefined && file.profiles[name] === undefined) {
    throw new UsageError(`Profile "${name}" does not exist. Run syntra login --profile ${name}.`);
  }

  let token: string | null = null;
  let tokenSource: Settings['tokenSource'] = null;
  if (flags.tokenFile !== undefined) {
    token = readTokenFile(io, flags.tokenFile);
    tokenSource = '--token-file';
  } else if (io.env.SYNTRA_TOKEN) {
    token = io.env.SYNTRA_TOKEN.trim();
    tokenSource = 'SYNTRA_TOKEN';
  } else if (profile.token) {
    token = profile.token;
    tokenSource = 'profile';
  }
  if (token !== null) checkTokenShape(token, tokenSource!);

  return {
    profileName: name,
    url: normaliseUrl(flags.url ?? io.env.SYNTRA_URL ?? profile.url ?? null),
    token,
    tokenSource,
    caFile: flags.caFile ?? io.env.SYNTRA_CA_FILE ?? profile.caFile ?? null,
  };
}

function readTokenFile(io: Io, path: string): string {
  try {
    return io.readFile(path).trim();
  } catch {
    throw new UsageError(`Token file ${path} could not be read.`);
  }
}

/** Refuses anything that is not one of ours, without repeating what it was. */
export function checkTokenShape(token: string, source: string): void {
  if (!token.startsWith(TOKEN_PREFIX) || /\s/.test(token)) {
    throw new UsageError(`Token from ${source} is not a Syntra API token (${TOKEN_PREFIX}…).`);
  }
}

/** `https://acme.example.com/` and `https://acme.example.com` are one server. */
export function normaliseUrl(raw: string | null): string | null {
  if (raw === null || raw.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new UsageError(`Server URL "${raw}" is not a URL. Use the address of the console, such as https://acme.syntra.example.`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new UsageError(`Server URL "${raw}" must start with https://.`);
  }
  if (url.username || url.password) {
    throw new UsageError('Server URL must not contain a user name or password.');
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

/** Plain http to anything but this machine sends the token in clear text. */
export function isCleartextRemote(url: string): boolean {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:') return false;
  return !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) && !parsed.hostname.endsWith('.localhost');
}
