/**
 * Exit codes, and the errors that carry them.
 *
 * A script branches on the code, never on the text:
 *
 * | Code | Meaning |
 * | ---- | ------- |
 * | 0 | Done. |
 * | 1 | The operation finished and failed: a run failed, a change request was rejected. |
 * | 2 | Usage: an unknown command or flag, a missing argument, no server or token configured. |
 * | 3 | Refused by the API (a 4xx): not allowed, not found, invalid, conflicting. |
 * | 4 | Waiting for a person: a run needs review, a change is held for approval. |
 * | 5 | The server failed (a 5xx) or could not be reached (network, TLS, timeout). |
 */
export const EXIT = {
  ok: 0,
  failed: 1,
  usage: 2,
  refused: 3,
  waiting: 4,
  unavailable: 5,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** An error the CLI prints as it is and exits with `code`. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly code: ExitCode,
    /** Printed only with `--verbose`. */
    readonly verboseDetail: string | null = null,
  ) {
    super(message);
    this.name = 'CliError';
  }
}

export class UsageError extends CliError {
  constructor(message: string) {
    super(message, EXIT.usage);
    this.name = 'UsageError';
  }
}

/** An RFC 9457 problem the API answered with. */
export interface Problem {
  type: string;
  title: string;
  status: number;
  detail?: string;
  errors?: { path: string; message: string }[];
  requestId?: string;
  [member: string]: unknown;
}

/**
 * Problem types that mean "a person has to act first", not "no".
 * `change-approval-required` is a held write sent without a reason;
 * `run-needs-confirmation` and `run-blocked` are a blocked run applied without
 * `--confirm`; `four-eyes-required` is a write stop only another
 * administrator may lift.
 */
const WAITING_TYPES = new Set([
  'change-approval-required',
  'run-needs-confirmation',
  'run-blocked',
  'four-eyes-required',
]);

/** The last segment of a problem `type`: `forbidden`, `not-found`. */
export function problemKind(problem: Pick<Problem, 'type'>): string {
  return problem.type.slice(problem.type.lastIndexOf('/') + 1);
}

/** The API answered with a problem. */
export class ApiError extends CliError {
  constructor(
    readonly problem: Problem,
    readonly method: string,
    readonly path: string,
    readonly requestId: string | null,
  ) {
    super(
      formatProblem(problem),
      problem.status >= 500
        ? EXIT.unavailable
        : WAITING_TYPES.has(problemKind(problem))
          ? EXIT.waiting
          : EXIT.refused,
      `${method} ${path} answered ${problem.status} ${problemKind(problem)}${requestId ? `, request id ${requestId}` : ''}.`,
    );
    this.name = 'ApiError';
  }

  get kind(): string {
    return problemKind(this.problem);
  }
}

/** The title, then the detail when it adds something, then any field errors. */
export function formatProblem(problem: Problem): string {
  let text = problem.title || `Request failed (${problem.status})`;
  const detail = problem.detail?.trim();
  if (detail && detail !== problem.title) text += `: ${detail}`;
  if (!/[.!?]$/.test(text)) text += '.';
  for (const error of problem.errors ?? []) {
    text += `\n  ${error.path ? `${error.path}: ` : ''}${error.message}`;
  }
  return text;
}
