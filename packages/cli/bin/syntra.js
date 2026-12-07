#!/usr/bin/env node
// The built CLI. Run `pnpm --filter @syntra/cli build` first; in the
// repository, `pnpm syntra <command>` runs the source without building.
import('../dist/main.js').catch((error) => {
  if (error && error.code === 'ERR_MODULE_NOT_FOUND') {
    console.error('syntra is not built. Run pnpm --filter @syntra/cli build.');
    process.exit(1);
  }
  throw error;
});
