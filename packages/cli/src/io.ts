import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createNodeTransport, type Transport, type TransportOptions } from './transport.js';

/**
 * Everything the CLI reads from or writes to the world, in one place, so a
 * test can run every command against a fake server with no terminal.
 */
export interface Io {
  env: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  homedir: string;
  stdout(text: string): void;
  stderr(text: string): void;
  /** Whether a person is at the keyboard: stdin and stderr are terminals. */
  interactive: boolean;
  /** One line typed at the terminal, echoed. */
  readLine(prompt: string): Promise<string>;
  /**
   * A secret: typed at the terminal without echo, or read whole from stdin
   * when stdin is a pipe. Never echoed, never logged.
   */
  readSecret(prompt: string): Promise<string>;
  /** Reads a file the user named (`--ca-file`, `--token-file`, `--data @file`). */
  readFile(path: string): string;
  transport(options: TransportOptions): Transport;
  sleep(ms: number): Promise<void>;
  now(): Date;
}

/** The real terminal, file system and network. */
export function nodeIo(): Io {
  const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  return {
    env: process.env,
    platform: process.platform,
    homedir: homedir(),
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    interactive,
    readLine: (prompt) => readTerminalLine(prompt, true),
    readSecret: (prompt) => (process.stdin.isTTY ? readTerminalLine(prompt, false) : readAllStdin()),
    readFile: (path) => readFileSync(path, 'utf8'),
    transport: createNodeTransport,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date(),
  };
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8').trim();
}

/**
 * One line from the terminal. With `echo` false the terminal is put in raw
 * mode and nothing typed is written back, not even a mask, so the length of
 * the secret is not shown either.
 */
function readTerminalLine(prompt: string, echo: boolean): Promise<string> {
  const stdin = process.stdin;
  process.stderr.write(prompt);
  return new Promise((resolve, reject) => {
    let value = '';
    const raw = !echo && stdin.isTTY;
    if (raw) stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();

    const finish = (error: Error | null) => {
      stdin.off('data', onData);
      if (raw) stdin.setRawMode(false);
      stdin.pause();
      if (!echo) process.stderr.write('\n');
      if (error) reject(error);
      else resolve(value.trim());
    };

    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return finish(null);
        if (char === '\u0003') return finish(new Error('Cancelled.'));
        if (char === '\u0004') return finish(null);
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += char;
      }
    };
    stdin.on('data', onData);
  });
}
