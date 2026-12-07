// Refuses `npm pack`, `npm publish`, `pnpm pack` and `pnpm publish`.
//
// The CLI ships in this repository, built from source with
// `pnpm --filter @syntra/cli build`; it is not published to any registry.
// `"private": true` in package.json already makes npm and pnpm refuse to
// publish it. This is the second lock, for `pack`, which `private` does not stop.
console.error('@syntra/cli is not published. Build it with pnpm --filter @syntra/cli build.');
process.exit(1);
