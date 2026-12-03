// Refuses `npm pack` and `npm publish`.
//
// In the workspace `main` and `exports` point at `src/*.ts`, so the other
// packages and the tests use the source. `publishConfig` points them at `dist`
// for the tarball, and only pnpm applies `publishConfig` to those fields. A
// tarball packed by npm would name files it does not contain.
const agent = process.env.npm_config_user_agent ?? '';
if (!agent.startsWith('pnpm/')) {
  console.error('@syntra/connector-sdk is packed and published with pnpm only. Run `pnpm pack` or `pnpm publish`.');
  process.exit(1);
}
