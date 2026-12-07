import { readFileSync } from 'node:fs';
import { run } from '../cli.js';
import type { ExitCode } from '../errors.js';
import type { Io } from '../io.js';
import { createNodeTransport, type Transport, type TransportOptions } from '../transport.js';

/** A token that is obviously not one, long enough to be found in any output. */
export const TOKEN = `syntra_pat_${'t'.repeat(43)}`;

export interface TestIo extends Io {
  out: string[];
  err: string[];
  /** Answers to `readLine`, in order. */
  answers: string[];
  /** What `readSecret` returns. */
  secret: string;
  prompts: string[];
  /** Milliseconds `sleep` has been asked for, in total; also moves `now`. */
  slept: number;
}

export function testIo(overrides: Partial<Pick<Io, 'env' | 'platform' | 'interactive'>> & {
  transport?: (options: TransportOptions) => Transport;
} = {}): TestIo {
  let clock = Date.parse('2026-12-06T12:00:00Z');
  const io: TestIo = {
    env: overrides.env ?? {},
    platform: overrides.platform ?? process.platform,
    homedir: '/nonexistent-home',
    out: [],
    err: [],
    answers: [],
    secret: '',
    prompts: [],
    slept: 0,
    interactive: overrides.interactive ?? false,
    stdout: (text) => io.out.push(text),
    stderr: (text) => io.err.push(text),
    readLine: async (prompt) => {
      io.prompts.push(prompt);
      return io.answers.shift() ?? '';
    },
    readSecret: async (prompt) => {
      io.prompts.push(prompt);
      return io.secret;
    },
    readFile: (path) => readFileSync(path, 'utf8'),
    transport: overrides.transport ?? createNodeTransport,
    sleep: async (ms) => {
      io.slept += ms;
      clock += ms;
    },
    now: () => new Date(clock),
  };
  return io;
}

export interface Ran {
  code: ExitCode;
  stdout: string;
  stderr: string;
  io: TestIo;
}

export async function syntra(io: TestIo, ...argv: string[]): Promise<Ran> {
  io.out.length = 0;
  io.err.length = 0;
  const code = await run(argv, io);
  return { code, stdout: io.out.join(''), stderr: io.err.join(''), io };
}
