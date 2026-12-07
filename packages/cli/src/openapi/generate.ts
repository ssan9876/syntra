/**
 * Writes `src/generated/api.ts` from the committed OpenAPI document,
 * `apps/api/openapi.json`, for the operations the CLI calls.
 *
 *   pnpm --filter @syntra/cli api:generate
 *   pnpm --filter @syntra/cli api:check     # fails when the file is stale
 *
 * Nothing is fetched from a server. `render.test.ts` fails as well when the
 * committed file and the document disagree, so a route change that forgets
 * this step is caught by the suite.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { API_DOCUMENT_PATH, GENERATED_PATH, renderApiModule } from './render.js';

const rendered = renderApiModule(JSON.parse(readFileSync(API_DOCUMENT_PATH, 'utf8')));

if (process.argv.includes('--check')) {
  if (readFileSync(GENERATED_PATH, 'utf8') !== rendered) {
    console.error('packages/cli/src/generated/api.ts is out of date. Run pnpm --filter @syntra/cli api:generate.');
    process.exit(1);
  }
  console.log('packages/cli/src/generated/api.ts is current.');
} else {
  writeFileSync(GENERATED_PATH, rendered);
  console.log('Wrote packages/cli/src/generated/api.ts.');
}
