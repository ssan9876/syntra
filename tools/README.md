# tools/

## `mutate.mjs`

A minimal mutation runner for one feature's files. It applies one textual
mutation at a time to a source file, runs a named subset of the suite against
it, and records whether anything failed. The question it answers is not
coverage — it is whether the tests are *capable* of failing when the code is
wrong, which a green suite cannot answer about itself.

```bash
pnpm mutants:lint                                  # node tools/mutate.mjs lint
node tools/mutate.mjs verify <mutants.json>
node tools/mutate.mjs run    <mutants.json> [from] [to]
```

`lint` runs no tests: it fails when an entry's `find` text is not in its file
exactly once, or its `pattern` names no test in its test file. Run it after
moving or rewriting code a mutants file covers, and repair the entry (or delete
it, if the logic it mutated is gone) in the same change.

`verify` runs every selector against pristine code first, so a selector that
matches no test does not read as a mutant every test caught. `run` applies
each mutation in turn and records a kill or a survivor. Both write a log next
to the input file: `<name>.verify.log` or `<name>.run.log`. Both need the test
database, like the suite itself.

## `*-mutants.json`

One file per feature that was mutation-tested:

| File | Covers |
|---|---|
| `target-setup-mutants.json` | Target create/update and the credential borrow check, account profiles, business-rule condition caps, guard thresholds, and the entitlement catalog refresh and remit (`target-service.ts`, `entitlement-service.ts`, `@syntra/contracts` `provision.ts`) |
| `run-preview-mutants.json` | The provision run preview: supersession, the observed inventory, drift findings, holder counts (`run-service.ts`, `observed-key.ts`) |
| `run-apply-mutants.json` | Applying a run: selection, container moves, archive, the initial password, adoption of landed writes, run status (`apply.ts`, `guard.ts`) |
| `syntra-login-link-mutants.json` | Linking Syntra logins to people and applying login (de)activation (`syntra-user.ts`) |
| `several-logins-mutants.json` | Planning deactivation and reactivation for a person with more than one Syntra login (`plan.ts`, `run-service.ts`) |

Each entry names the file to mutate, the exact text to find and replace
(written with `\n`; a CRLF checkout is matched as LF), the test file to run,
and a pattern used to select which test(s) exercise it. These are inputs to
`mutate.mjs`, not generated — write a new one by hand for a new feature and
run it with the commands above.

The `.run.log` and `.verify.log` files a run writes beside its input are
**local output, not part of the repository** — `.gitignore` excludes `*.log`,
so they are never committed and are not a record anybody else can read. Treat
them as the working output of the run in front of you: read the survivors,
then act on them. What is worth keeping goes into the mutants file itself, or
into a test.
