/**
 * `@syntra/cli` as a library: what the tests, and the API suite's end-to-end
 * tests of the CLI, drive. The `syntra` command itself is `main.ts`.
 */
export { run, COMMANDS, helpText } from './cli.js';
export { EXIT, type ExitCode } from './errors.js';
export type { Io } from './io.js';
export type { HttpRequest, HttpResponse, Transport, TransportOptions } from './transport.js';
