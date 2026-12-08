/**
 * Fails a test whose requests got an answer its OpenAPI description does not
 * describe.
 *
 * `buildTestApp` checks every successful JSON answer of a route with a
 * published `response` schema (`apps/api/src/openapi/conformance.ts`) and
 * records what did not match. The hook cannot throw into the test from inside
 * the server, so this does it once the test is over: the test that made the
 * request is the one that goes red, with the route and the member named.
 */
import { afterEach } from 'vitest';
import { takeResponseViolations } from './apps/api/src/openapi/conformance.js';

afterEach(() => {
  const violations = takeResponseViolations();
  if (violations.length === 0) return;
  const lines = violations.map(
    (violation) => `${violation.route} does not match its OpenAPI response schema:\n  ${violation.issues.join('\n  ')}`,
  );
  throw new Error(
    `${[...new Set(lines)].join('\n')}\nCorrect the handler or the \`response\` in the module's .openapi.ts.`,
  );
});
