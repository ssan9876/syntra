/**
 * A minimal mutation runner for one task's files.
 *
 * Applies one textual mutation at a time to a source file, runs a named
 * subset of the suite, and records whether anything failed. The point is not
 * coverage: it is whether the tests are CAPABLE of failing when the code is
 * wrong, which is the only question a green suite cannot answer about itself.
 *
 *   node tools/mutate.mjs lint   [mutants.json ...]
 *   node tools/mutate.mjs verify <mutants.json>
 *   node tools/mutate.mjs run    <mutants.json> [from] [to]
 *
 * `lint` runs no tests. It fails when an entry's `find` text is not in its
 * file exactly once, or its `pattern` names no test in its test file: the
 * code moved and the entry did not. With no arguments it checks every
 * `tools/*-mutants.json`.
 *
 * `find` and `replace` are written with `\n`. A checkout with CRLF line
 * endings is matched and mutated as if it had LF, and written back with CRLF.
 *
 * ## The verdict comes from vitest's summary, not from its exit code
 *
 * On this platform `vitest run` reliably PRINTS its summary and then
 * sometimes does not exit — most often after a failing test, which is exactly
 * what a mutation run produces. Waiting on the exit code turns a ten-second
 * answer into a five-minute timeout, and a timeout read as a non-zero exit is
 * a **false kill**: the runner would report that the tests caught the
 * mutation when all it observed was a process that would not close.
 *
 * So the child is watched for the `Duration` line that ends every vitest
 * summary, the summary is parsed, and the process tree is killed. A run whose
 * summary never appears is `INCONCLUSIVE` — never a kill.
 *
 * `verify` runs every selector against PRISTINE code first: a selector that
 * matches no test would otherwise look exactly like a mutant every test
 * caught.
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [, , mode, listPath, fromArg, toArg] = process.argv;
const TIMEOUT_MS = 180_000;

const toLf = (text) => text.replace(/\r\n/g, '\n');

/** How many times `find` occurs in `source`, line endings ignored. */
const occurrences = (source, find) => toLf(source).split(toLf(find)).length - 1;

/**
 * `source` with its one `find` swapped for `replace`, in the file's own line
 * endings. A function replacer, because a string one reads `$&`, `$'` and
 * `` $` `` in `replace` as substitution patterns, and template literals in
 * TypeScript are full of `$`.
 */
function mutated(source, find, replace) {
  const out = toLf(source).replace(toLf(find), () => toLf(replace));
  return source.includes('\r\n') ? out.replace(/\n/g, '\r\n') : out;
}

/**
 * Real ANSI sequences: ESC `[` … `m`.
 *
 * Stripping only the bracket half leaves a stray ESC in front of every
 * summary label, and ESC is not whitespace — so an anchored `\n\s*Duration`
 * never matches, the summary is never recognised, and every mutant comes back
 * INCONCLUSIVE. A whole pass reporting nothing, for one missing character in
 * a regex. Found by running it.
 */
const strip = (text) => text.replace(/\[[0-9;]*m/g, '');

const readList = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

let mutants = [];
let logPath = null;
if (mode === 'verify' || mode === 'run') {
  mutants = readList(listPath);
  logPath = listPath.replace(/\.json$/, `.${mode}.log`);
}

function say(line) {
  console.log(line);
  if (logPath !== null) fs.appendFileSync(logPath, `${line}\n`);
}

function killTree(pid) {
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    /* already gone */
  }
}

/**
 * vitest's own entry point, run through `node` and NOT through `npx`.
 *
 * `spawn(..., { shell: true })` concatenates the arguments into one command
 * line WITHOUT quoting them -- Node says so itself, DEP0190 -- so a `-t`
 * pattern with spaces in it arrives as `-t refuses` followed by `a`, `blank`
 * and `name` as positional FILE filters. vitest then runs whatever files
 * those substrings happen to match, with a name filter nobody asked for.
 *
 * That is not a slow runner, it is a runner measuring something else: the
 * first pass built on it reported kills for mutants whose test never ran.
 * Resolving the binary and spawning `node` with a real argv removes the shell
 * from the loop entirely.
 */
// Through `package.json`'s `bin`: vitest's `exports` no longer lists
// `./vitest.mjs`, so resolving that subpath throws.
const VITEST_PACKAGE = createRequire(import.meta.url).resolve('vitest/package.json');
const VITEST_BIN = path.join(
  path.dirname(VITEST_PACKAGE),
  JSON.parse(fs.readFileSync(VITEST_PACKAGE, 'utf8')).bin.vitest,
);

function vitest(testFile, pattern) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [VITEST_BIN, 'run', testFile, '-t', pattern],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let out = '';
    let settled = false;

    const settle = (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killTree(child.pid);
      const clean = strip(out);
      // The `Tests` line, not the `Test Files` line. `\bTests` cannot match
      // "Test Files", so the two counts can never cross.
      const lines = [...clean.matchAll(/\n\s*Tests\s+(.+)/g)];
      const summary = lines.at(-1)?.[1] ?? '';
      resolve({
        reason,
        // Whether the summary was PARSED, not whether the Duration watcher
        // happened to fire before `close` did. A run that printed its result
        // and then exited normally is a result, and reading `reason` instead
        // marked every one of them inconclusive.
        sawSummary: summary !== '',
        passed: Number(/(\d+) passed/.exec(summary)?.[1] ?? 0),
        failed: Number(/(\d+) failed/.exec(summary)?.[1] ?? 0),
        noTests: /No test (files )?found/i.test(clean),
      });
    };

    const timer = setTimeout(() => settle('timeout'), TIMEOUT_MS);
    const scan = (chunk) => {
      out += chunk;
      // The last line vitest writes before it is done with the run.
      if (/Duration\s+[\d.]+\s*m?s/.test(strip(out))) {
        setTimeout(() => settle('summary'), 300);
      }
    };
    child.stdout.on('data', scan);
    child.stderr.on('data', scan);
    child.on('close', () => settle(out.length > 0 ? 'exit' : 'empty'));
  });
}

async function verify() {
  const seen = new Set();
  let bad = 0;
  for (const m of mutants) {
    const key = `${m.test}::${m.pattern}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const found = occurrences(fs.readFileSync(m.file, 'utf8'), m.find);
    const r = await vitest(m.test, m.pattern);
    const ok = r.passed > 0 && r.failed === 0 && found === 1;
    if (!ok) bad += 1;
    say(
      `${ok ? 'ok  ' : 'BAD '}\t${m.id}\t${r.passed}p/${r.failed}f\t${r.reason}\tfind x${found}\t${m.pattern}`,
    );
  }
  say(`\n${bad} selectors or patterns need attention`);
}

async function run() {
  const from = fromArg ? Number(fromArg) : 0;
  const to = toArg ? Number(toArg) : mutants.length;

  const pristine = new Map();
  for (const m of mutants) {
    if (!pristine.has(m.file)) pristine.set(m.file, fs.readFileSync(m.file, 'utf8'));
  }
  const restore = () => {
    for (const [file, text] of pristine) fs.writeFileSync(file, text);
  };
  process.on('exit', restore);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    process.on(signal, () => {
      restore();
      process.exit(1);
    });
  }

  const results = [];
  for (let i = from; i < to && i < mutants.length; i += 1) {
    const m = mutants[i];
    const original = pristine.get(m.file);
    const found = occurrences(original, m.find);
    if (found !== 1) {
      results.push({ id: m.id, verdict: 'BAD_PATTERN', note: m.note });
      say(`${m.id}\tBAD_PATTERN\t${found} occurrences`);
      continue;
    }
    fs.writeFileSync(m.file, mutated(original, m.find, m.replace));
    const started = Date.now();
    const r = await vitest(m.test, m.pattern);
    fs.writeFileSync(m.file, original);

    const verdict = !r.sawSummary
      ? 'INCONCLUSIVE'
      : r.failed > 0
        ? 'KILLED'
        : r.passed > 0
          ? 'SURVIVED'
          : 'INCONCLUSIVE';
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    results.push({
      id: m.id,
      verdict,
      seconds,
      passed: r.passed,
      failed: r.failed,
      note: m.note,
    });
    say(`${m.id}\t${verdict}\t${seconds}s\t${r.passed}p/${r.failed}f\t${m.note ?? ''}`);
  }

  fs.writeFileSync(
    listPath.replace(/\.json$/, `.results.${from}-${to}.json`),
    JSON.stringify(results, null, 2),
  );
  const tally = (v) => results.filter((r) => r.verdict === v).length;
  say(
    `\n${tally('KILLED')} killed, ${tally('SURVIVED')} survived, ` +
      `${tally('INCONCLUSIVE')} inconclusive, of ${results.length}`,
  );
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** vitest's `it.each` placeholders and a template literal's `${…}`. */
const PLACEHOLDER = /%[sdifjoO#]|\$\{[^}]*\}|\$[A-Za-z_][\w.]*/;
const STRING_LITERAL = /'((?:\\.|[^'\\\n])*)'|"((?:\\.|[^"\\\n])*)"|`((?:\\.|[^`\\])*)`/g;

/**
 * Whether `pattern` names a test in `source`, read statically: the pattern
 * appears in the file once `\'` and friends are unescaped, or it is an
 * instance of a title with `%s`-style placeholders (`it.each`).
 */
function namesATest(source, pattern) {
  if (source.replace(/\\(['"`\\])/g, '$1').includes(pattern)) return true;
  for (const match of source.matchAll(STRING_LITERAL)) {
    const title = (match[1] ?? match[2] ?? match[3]).replace(/\\(.)/g, '$1');
    if (!PLACEHOLDER.test(title)) continue;
    const shape = title.split(new RegExp(PLACEHOLDER.source, 'g')).map(escapeRegExp).join('.*');
    if (new RegExp(shape).test(pattern)) return true;
  }
  return false;
}

function lint() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const lists = process.argv.slice(3);
  const files =
    lists.length > 0
      ? lists
      : fs
          .readdirSync(here)
          .filter((name) => name.endsWith('-mutants.json'))
          .map((name) => path.join(here, name));

  const read = new Map();
  const text = (file) => {
    if (!read.has(file)) read.set(file, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
    return read.get(file);
  };

  let problems = 0;
  let entries = 0;
  for (const list of files) {
    const name = path.basename(list);
    const ids = new Set();
    for (const m of readList(list)) {
      entries += 1;
      const fail = (what) => {
        problems += 1;
        console.log(`${name}\t${m.id ?? '?'}\t${what}`);
      };
      const missing = ['id', 'file', 'test', 'find', 'replace', 'pattern'].filter(
        // An empty `replace` is a deletion, and fine.
        (key) => typeof m[key] !== 'string' || (m[key] === '' && key !== 'replace'),
      );
      if (missing.length > 0) {
        fail(`missing ${missing.join(', ')}`);
        continue;
      }
      if (ids.has(m.id)) fail('duplicate id');
      ids.add(m.id);
      if (toLf(m.find) === toLf(m.replace)) fail('replace is the same as find');

      const source = text(m.file);
      if (source === null) fail(`file not found: ${m.file}`);
      else {
        const found = occurrences(source, m.find);
        if (found !== 1) fail(`find occurs ${found} times in ${m.file}`);
      }

      const tests = text(m.test);
      if (tests === null) fail(`test file not found: ${m.test}`);
      else if (!namesATest(tests, m.pattern)) fail(`no test named "${m.pattern}" in ${m.test}`);
    }
  }

  console.log(`${entries} mutants in ${files.length} files, ${problems} problems`);
  if (problems > 0) process.exitCode = 1;
}

if (mode === 'lint') lint();
else if (mode === 'verify') await verify();
else if (mode === 'run') await run();
else throw new Error(`unknown mode: ${mode}`);
