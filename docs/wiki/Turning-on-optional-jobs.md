Several jobs are off until the caller passes `true` for the input of the same name (`integration` switches on two, `integration` and `integration-floor`). Most run a command the caller names in a `<job>-command` input. A job switched off reports `skipped`, and `Chain result` accepts that skip; a job switched on and skipped for any other reason fails the chain.

## Steps

1. **Pick the jobs.** The optional jobs, what they run and their command inputs:

   | Job | Runs | Command input (default) |
   | --- | --- | --- |
   | `encoding-guard` | the command after a locked Composer install | `encoding-guard-command` (none) |
   | `vitest` | the command after `npm ci` | `vitest-command` (`npm run test:js`) |
   | `vite-build` | the command after a locked Composer install and `npm ci` | `vite-build-command` (`npm run build`) |
   | `browser-tests` | the command after Chromium is installed for Playwright, on Linux | `browser-tests-command` (`npm run test:browser`) |
   | `compatibility-highest` | the newest allowed `statamic/cms` raised in the runner, then `composer stan` and `composer test`, on Linux | `compatibility-highest-advisory` (`false`) |
   | `js-mutation` | StrykerJS over the caller's JavaScript source, on Linux | `js-mutation-paths` (`src`) |
   | `mutation-smoke` | the command with PCOV loaded | `mutation-smoke-command` (none) |
   | `floor-lint` | the command under the repository's supported floor PHP, `floor-lint-php` (`8.2`) | `floor-lint-command` (`php scripts/lint-floor.php`) |
   | `download-archive` | a check that the GitHub download holds only what the plugin runs | `download-archive-command` (`node scripts/check-download-archive.mjs`) |
   | `phpcs` | the WordPress security sniffs after a locked Composer install | `phpcs-command` (`composer test:phpcs`) |
   | `guard` | a check that no tracked path looks like a secret or personal data | `guard-patterns` (extra patterns, none), `guard-exclude` (exact paths to skip, none) |
   | `dev-lint` | `php -l` on every PHP file under the development PHP | `dev-lint-exclude` (paths to skip, none) |
   | `changed-tests` | a pull request's changed test files against the base branch's source, reporting each file; on by default, so `changed-tests: false` turns it off | `changed-tests-paths` (`tests/Unit`) |
   | `spell` | the caller's cspell over a pull request's changed files, or the command on any other event ([details](#checking-spelling-and-parallel-safety)) | `spell-command` (`npm run spell`) |
   | `parallel-safety` | the caller's script that finds tests unsafe to run in parallel ([details](#checking-spelling-and-parallel-safety)) | `parallel-safety-script` (`scripts/check-parallel-safe-tests.php`) |
   | `integration` | the Integration suite at the current versions and at the floor, on Linux (step 4) | none; `integration-floor-php` and `integration-floor-wordpress` are required |

2. **Switch each on, and name a command where it has no default.** `encoding-guard`, `mutation-smoke`, `floor-lint`, `download-archive` and `phpcs` fail with `<job> is on but <job>-command is empty` when the command is empty. `vitest`, `vite-build`, `browser-tests` and `spell` have a default command, so leave the input out to run it. From v0.39.7 an empty value there fails with the same line, on every event; up to v0.39.6 it runs nothing and passes.

   ```yaml
   with:
     vitest: true
     mutation-smoke: true
     mutation-smoke-command: '<the command that smoke-tests the mutation tooling>'
   ```

3. **For a WordPress plugin,** the caller template's example turns on the plugin jobs and switches off what a plugin does not run:

   ```yaml
   with:
     mutate: false
     mutate-ignore-paths: includes
     floor-lint: true
     floor-lint-php: '8.2'
     download-archive: true
     phpcs: true
     pest-command: composer test:unit
   ```

   A plugin that does not receive the `pest-testing` skill also passes `global-test-symbols: false`. An Integration suite that runs at the current versions and at the supported floor needs no job of its own: see step 4. Any other integration matrix, such as single and multisite, stays a plain job in the caller, listed in the `needs:` of its `CI` job; that job can use the [`wordpress-integration` action](Jobs.md#wordpress-integration-environment). A plugin whose mutation pass boots WordPress passes `mutate-wordpress: true` ([Running the full mutation pass](Running-the-full-mutation-pass.md)).

4. **To run a plugin's Integration suite at the floor and the current versions,** pass `integration: true` and the floor. The `integration` job runs `composer test:integration` after the repository's setup action, from `tests/Integration`. The `integration-floor` job installs the floor PHP and no root dependencies, sets up from `tests/IntegrationFloor`, runs `composer test:integration:floor`, and fails when the PHP or WordPress under test is not the floor. Both jobs are Linux only, and `Chain result` needs them. Added after v0.32.0.

   ```yaml
   with:
     integration: true
     integration-floor-php: '8.2'
     integration-floor-wordpress: '6.8'
   ```

**Note:** `guard-patterns` adds to the built-in patterns (`wp-config.php`, `.sql` and `.sql.gz`, `.csv`, `.tsv`, `.xls` and `.xlsx`, `.env` and `.env.<anything>`, `.pem`, `.key`) and never replaces them. A tracked `.env.example` is the one name the built-in `.env` pattern lets through. `dev-lint` always skips `vendor` and `node_modules`.

## How a command input runs

Each command input runs as `bash -eo pipefail -c "<command>"`. A command with several lines stops at the first line that fails, and a pipeline fails when any command in it fails. Through v0.39.7 only the last command decided the result. Write `|| true` after a command that may fail.

## Reference

- [Inputs](Inputs.md): every input and its default.
- [Jobs](Jobs.md): which runners each optional job uses.

<!-- cspell:ignore PCOV phpcs -->

## Mutating JavaScript

`js-mutation: true` runs StrykerJS with its Vitest runner over the JavaScript the caller names in `js-mutation-paths`. The PHP `mutation` job does not touch JavaScript, and the two do not share inputs.

1. **Install StrykerJS in the caller.** Add `@stryker-mutator/core` and `@stryker-mutator/vitest-runner` as dev dependencies, and keep a `stryker.config.json` (or `.js`, `.mjs`, `.cjs`) in the repository root that sets `testRunner` to `vitest`. The job fails with the names it looked for when no configuration is there.
2. **Name the source.** `js-mutation-paths` lists the directories that hold first-party JavaScript. Test files, `node_modules` and vendored copies under them are skipped.
3. **Read the result.** A pull request or a push mutates only the changed files, and a pull request that changes none passes having mutated nothing. A scheduled or dispatched run mutates every tracked file under the paths. Every run fails when a path in `js-mutation-paths` matches no tracked JavaScript source file, and names the path. The job summary lists the mutant counts, the score and each unexplained survivor with its file and line.

The job fails on a mutant that survived, on one no test reached, on an annotation without a reason, and on a line whose annotation ignores more than five mutants. It also fails when every mutant ended in a runtime or compile error, since no test was measured then. Kill a survivor with a test, remove the code, or annotate the line above it:

```js
// Stryker disable next-line StringLiteral: the prefix is display text that no behavior reads
export const greet = (name) => 'hi ' + name
```

The text after the colon is the reason. StrykerJS records an annotation with no text after it, or with no colon, as `Ignored using a comment`, and the job treats that as no reason.

## Callers whose `engines` require a newer npm

`vitest`, `vite-build`, `browser-tests`, `js-mutation` and `spell` run `npm ci` on the npm that the runner's Node 22 ships, which was 10.9.9 on 2026-12-24. A repository whose `package.json` `engines` require npm 11 or newer fails there:

```text
npm error code EBADENGINE
npm error notsup Required: {"npm":">=11.10.0"}
npm error notsup Actual:   {"npm":"10.9.9","node":"v22.24.0"}
```

Pass `npm-version` in the caller, such as `npm-version: ^11.10.0`. The chain does not read `engines.npm` itself, because a range like `>=11.10.0` has no ceiling and would install whatever npm is newest, a version the repository may never have run on.

A `browser-tests` caller whose tests draw a map or canvas with WebGL also sets `launchOptions: { args: ['--enable-unsafe-swiftshader'] }` in its Playwright configuration, since headless Chromium draws WebGL in software only when asked to. The job passes no browser flags of its own.

## Checking spelling and parallel safety

Two checks that the `pre-push-check` rule asks for before a push run on remote CI when a caller turns them on. Both are off by default.

- **`spell: true`** runs the caller's cspell. On a pull request it reads only the changed files whose names end in `md`, `php`, `js`, `mjs`, `ts`, `vue`, `yml` or `yaml`, with the caller's `cspell.json` and word lists, and fails naming each unknown word. A pull request that changes none of those files, or whose changed files `cspell.json` excludes, passes with a notice. On a push, a schedule or a dispatch it runs `spell-command` (default `npm run spell`) over the whole tree. The job runs `npm ci`, so cspell must be a dev dependency recorded in `package-lock.json`, and the job fails naming that cause when it is not installed.
- **`parallel-safety: true`** runs `php scripts/check-parallel-safe-tests.php`, or the path in `parallel-safety-script`, on a PHP runner chosen from `config.platform.php` as the other PHP jobs choose theirs. No Composer package is installed, so the script must read only PHP and the test files. When the file does not exist, the job fails with a message naming `parallel-safety-script`; set `parallel-safety` to `false` for a repository that has no such script.

A caller that sets neither input sees no new job and the same chain result.
