The inputs of `ci.yml`, which a caller passes with `with:`. Every input has a default, so a caller that passes none runs the chain with those defaults. Job ids in a list are separated by spaces. The source of truth is the `on.workflow_call.inputs` block of [`.github/workflows/ci.yml`](https://github.com/UAMS-Web/uams-ci-workflows/blob/main/.github/workflows/ci.yml) at the tag a caller pins.

```yaml
jobs:
  checks:
    uses: UAMS-Web/uams-ci-workflows/.github/workflows/ci.yml@<tag>
    with:
      mutate-paths: src
```

## Runners

| Input | Type | Default | Effect |
| --- | --- | --- | --- |
| `linux-only` | boolean | `true` | Run every job on `ubuntu-latest` only, except the jobs named in `all-platform-jobs` or `windows-jobs`. Pass `false` to run each job on the runners its classification names. |
| `all-platform-jobs` | string | empty | Job ids run on all three runners whatever `linux-only` says. Naming `mutate`, `mutate-plan`, `mutate-coverage` or `result` changes nothing, and naming `browser-tests`, `compatibility-highest`, `integration` or `integration-floor` fails that job, which runs on Linux only. |
| `windows-jobs` | string | empty | Job ids run on `ubuntu-latest` and `windows-latest` only, with no `macos-latest` leg, whatever `linux-only` says. A job also named in `all-platform-jobs` keeps all three. The jobs `all-platform-jobs` cannot move are not affected, and the ones it makes fail do so here too. |

See [Choosing runners for each job](Choosing-runners-for-each-job.md).

## Pest

| Input | Type | Default | Effect |
| --- | --- | --- | --- |
| `pest` | boolean | `true` | Run the `pest` job. Pass `false` where the suite runs as the caller's own jobs (private submodules, a secret, shards); the skip is accepted by `Chain result`. |
| `pest-command` | string | `composer test` | The command the `pest` job runs. The default runs with a JUnit report and the skip-baseline and slowest-class checks that read it; any other command runs as given, and those two checks are skipped unless `pest-report` names the report the command writes. |
| `pest-report` | string | empty | The path of the JUnit report a custom `pest-command` writes, such as `junit.xml` or `build/pest.xml`. Set, the skip-baseline and slowest-class checks run on that report after the command, and the job fails when the command wrote no report or an empty one. Empty skips both checks for a custom command. Ignored with the default command. |
| `pest-postgres-image` | string | `''` | A postgres image, such as `postgres:17`, that the `pest` job starts as a database service on `127.0.0.1` port `5432`, with no password. The service is Linux only, so a `pest` job that also asks for a Windows or macOS leg fails there. The `changed-tests` and `mutate` jobs get no database; a suite that needs one for them keeps those jobs in the caller. |
| `pest-postgres-user` | string | `postgres` | The role `pest-postgres-image` creates. It has no password, because the service accepts every connection and lives only for the job. |
| `pest-postgres-database` | string | `postgres` | The database `pest-postgres-image` creates. |
| `pest-mysql-image` | string | `''` | A mysql image, such as `mysql:8.4`, that the `pest` job starts as a database service on `127.0.0.1` port `3306`. The user is `root` with no password, and the database is `pest-mysql-database`. The service is Linux only, so a `pest` job that also asks for a Windows or macOS leg fails there. The `changed-tests` and `mutate` jobs get no database; a suite that needs one for them keeps those jobs in the caller. |
| `pest-mysql-database` | string | `testing` | The database `pest-mysql-image` creates, which the `root` user owns. |
| `share-floor-seconds` | number | `10` | Summed class time, in seconds, below which the `Slowest class` step skips its share check. `0` never skips it. |
| `global-test-symbols` | boolean | `true` | Run the `Global test symbols` step, which guards `pest --parallel` with a script of the `pest-testing` skill. Pass `false` in a repository that does not receive that skill. |

## PHP extensions

| Input | Type | Default | Effect |
| --- | --- | --- | --- |
| `extensions` | string | empty | PHP extensions to install, comma-separated as `shivammathur/setup-php` names them, such as `gd, zip`. Every job of `ci.yml` that runs the caller's setup action first installs them with `setup-php`, on every runner the job uses, and fails when one cannot be installed; `parallel-safety` installs them too. `setup-php` reads no extension from `composer.json`, so a package that needs `ext-gd` or `ext-zip` on a Windows leg is named here. Empty adds no step. The mutation jobs (`mutate`, `mutate-coverage`, `mutate-ignore` and `mutate-ignore-breadth`) and `integration-floor` are not covered. Added after v0.33.0. |

The caller's setup action then runs `setup-php` again on the same PHP minor, which only adds to what is loaded, so the caller's own copy of the action needs no change. See [Troubleshooting](Troubleshooting.md#composer-install-says-a-package-requires-an-extension-that-is-missing).

## Mutation testing

| Input | Type | Default | Effect |
| --- | --- | --- | --- |
| `mutate` | boolean | `true` | Run the `mutate` job. Pass `false` where the source holds no code a mutator changes. It also skips `mutate-ignore` unless that input is `true`, and always skips `mutate-ignore-breadth`. |
| `mutate-ignore` | boolean | `false` | Run the `mutate-ignore` job when `mutate` is `false`. It audits the `@pest-mutate-ignore` annotations without a mutation pass. It runs whenever `mutate` is `true`. Needs `check-mutate-ignore.php` from the `pest-testing` skill. |
| `mutate-ignore-breadth-timeout-minutes` | number | `60` | The timeout of the `mutate-ignore-breadth` job, clamped to `360`. See [Jobs](Jobs.md#annotation-breadth). Added after v0.29.1. |
| `mutate-ignore-paths` | string | empty | Paths the `mutate-ignore` and `mutate-ignore-breadth` jobs scan for annotations. Empty reads, for each job, whichever of `app`, `src` and `tests` exist, plus each existing entry of `mutate-paths`, for `mutate-ignore` (a root file named in `mutate-paths` is read; a pathspec exclusion or an entry that names nothing is left out with a notice), and the same plus `includes` for `mutate-ignore-breadth`. Added after v0.29.1. A WordPress plugin names its source directory, such as `includes`. A path with a space cannot be named. |
| `mutate-paths` | string | `src` | Paths the `mutate` job selects PHP files from, the paths `composer mutate` passes to `--path`. A pull request or a push mutates the changed files under them; a `schedule` or `workflow_dispatch` run mutates every tracked PHP file under them. `:(exclude)<path>` keeps a path out of both. |
| `mutate-parallel` | boolean | `false` | Passes `--parallel` to `composer mutate` in every mode, so the mutants of the `mutate` job run concurrently. For a changed file with so many mutants that a serial run does not fit the `360`-minute cap. Needs a `composer mutate` script that forwards its arguments to Pest and does not end in fixed test paths, which paratest rejects alongside `--parallel` ("Too many arguments, expected arguments path"), so a caller whose script ends in them leaves this off, and the `uams-web/patches-pest-plugin-mutate` patches. |
| `mutate-php-ini-values` | string | `''` | PHP ini settings for the `mutate-coverage` job and every `mutate` shard, in the form setup-php's `ini-values` takes, such as `zend.assertions=1, pcre.jit=0`. They are written to `php.ini`, so the parallel workers and the mutant processes read them too, and each job prints the value PHP reports for every setting named. A suite that needs `zend.assertions=1` fails under the production default of `-1` without it. It reaches no other job. |
| `mutate-timeout-minutes` | number | `45` | Timeout of the `mutate` job on a pull request or a push. A value above `360`, the longest job GitHub runs, is clamped to `360`. |
| `mutate-timeout-multiplier` | string | `''` | Multiplies the time limit of every mutant, for a runner slower under load than the one the suite was timed on, as a number from 1 to 100. The mutate job hands it to the plugin as `PEST_MUTATE_TIMEOUT_MULTIPLIER`, which `uams-web/patches-pest-plugin-mutate` reads from v1.8.0; an older patches package ignores it. Empty, the default, leaves the limit as it is. Added after v0.41.0. |
| `mutate-full-timeout-minutes` | number | `180` | Timeout of the `mutate` job on a `schedule` or `workflow_dispatch` run, which mutates every tracked PHP file under `mutate-paths`, in as many jobs as `mutate-shards` names. |
| `mutate-shards` | number | `1` | Number of jobs a scheduled or dispatched run splits the full pass across, and a pull request or a push splits its changed PHP files across (added after v0.29.2), balanced by file size. Clamped to the number of files and to 100; a plan of one job, clamped or the default, mutates only the files under `mutate-paths` (clamped plans fixed after v0.23.3, the default count after v0.26.0). A value that is not a whole number of 1 or more fails the run. |
| `mutate-advisory` | boolean | `false` | Run the `mutate` job, every shard of it, without its result gating `Chain result` or the caller's call job. A failing shard still reports its own check as failed, with its annotation, and its result reads `success` to `Chain result` and to a caller's aggregate job. A shard that runs out of time counts as failing (fixed in v0.28.1; earlier tags report it `cancelled` and fail `Chain result`). `mutate-plan`, `mutate-coverage`, `mutate-ignore` and `mutate-ignore-breadth` still gate. Added after v0.14.0. |
| `mutate-submodules` | string | empty | Paths of the caller's submodules the `mutate` job checks out, at depth 1. Empty checks out none. A path `.gitmodules` does not register as a submodule fails the job. A private submodule also needs the `mutate-submodules-token` secret. Added after v0.14.0. |
| `mutate-submodules-recursive` | boolean | `false` | Check out the submodules nested inside the ones `mutate-submodules` names as well. Added after v0.14.0. |
| `mutate-wordpress` | boolean | `false` | Stand up a WordPress integration environment in the `mutate` job before `composer mutate`: a database, a WordPress download, the Composer setup under `tests/Integration` and the `WP_TESTS_*` variables. Added after v0.17.0. |
| `mutate-wordpress-version` | string | empty | The WordPress version it downloads. Empty reads the version of `wp-phpunit/wp-phpunit` in `tests/Integration/composer.lock`. Added after v0.17.0. |
| `mutate-wordpress-multisite` | string | empty | `true` exports `WP_MULTISITE=1` and `false` exports `WP_MULTISITE=0`. Empty exports neither and leaves the choice to the suite. `false` does not override a suite that defines `WP_TESTS_MULTISITE` or `MULTISITE` as true. Added after v0.17.0. |
| `mutate-wordpress-database-image` | string | `mysql:8.0` | The image of the database container, a `mysql` or `mariadb` tag. Added after v0.17.0. |
| `mutate-wordpress-env` | string | empty | More variables to export for the suite, one `NAME=value` a line. The log shows them, so they are not for secrets. Added after v0.17.0. |
| `mutate-shared-coverage` | boolean | `false` | On a scheduled or dispatched run, produce one PHP coverage report of the whole suite in the `mutate-coverage` job and have every `mutate` shard load it, in place of each shard running the suite under coverage first. Needs a Pest mutate plugin that loads an existing report (UAMS-Web/patches-pest-plugin-mutate#138). Added after v0.18.0. |
| `mutate-changed-coverage-command` | string | empty | On a pull request or a push, collect coverage from only the test files that cover the changed files, and those changed since the base report was built, in place of running the whole suite first. See [Running the full mutation pass](Running-the-full-mutation-pass.md#shortening-a-changed-files-run). Added after v0.28.2. |
| `mutate-changed-report-uncovered` | boolean | `false` | With `mutate-changed-coverage-command` set, a changed-files run that would have run the whole suite leaves the files with no tests unmutated, lists them in the job summary and a warning, and passes; chosen tests that fail or run out of time fail the job (after v0.41.0). See [Running the full mutation pass](Running-the-full-mutation-pass.md#shortening-a-changed-files-run). Added after v0.31.0. |
| `mutate-coverage-command` | string | `vendor/bin/pest --parallel --exclude-group=serial --coverage-php="$MUTATE_COVERAGE_OUT"` | The command the coverage job runs first. It has to write a PHP coverage report to the path in `MUTATE_COVERAGE_OUT`. Added after v0.18.0. |
| `mutate-coverage-serial-command` | string | empty | A second command, for tests that cannot run in parallel, writing its own report to `MUTATE_COVERAGE_OUT`. The two reports are merged into one. Empty runs no second command. Added after v0.18.0. |
| `mutate-coverage-suite-seconds` | number | `0` | The seconds one serial run of the whole suite takes, handed to every shard as `PEST_MUTATE_SUITE_SECONDS` to size each mutant's time limit. `0` estimates it: the first command's seconds times the runner's CPUs, plus the serial command's seconds. The estimate overstates a parallel run's serial work, which only lengthens the limit. Added after v0.18.0. |
| `mutate-coverage-timeout-minutes` | number | `180` | The timeout of the `mutate-coverage` job, clamped to `360`. Added after v0.18.0. |

The `mutate` job also takes one secret, passed by name with `secrets:` beside `with:`. `secrets: inherit` cannot supply it, because a repository or organization secret's name cannot hold a hyphen.

| Secret | Required | Effect |
| --- | --- | --- |
| `mutate-submodules-token` | no | A token the `mutate` job fetches the named submodules with, in place of the job's own, for a submodule in a private repository. It needs read access to every submodule named. It is never written to disk, so later steps cannot read it. Without it the fetch uses the job's own token, which reads only the calling repository. Added after v0.14.0. |

See [Running the full mutation pass](Running-the-full-mutation-pass.md).

## Optional jobs

| Input | Type | Default | Effect |
| --- | --- | --- | --- |
| `encoding-guard` | boolean | `false` | Run the `encoding-guard` job. |
| `encoding-guard-command` | string | empty | The command it runs after a locked Composer install. |
| `php-checks` | boolean | `true` | Run `composer-validate`, `pint`, `rector` and `phpstan`, and set up PHP in `vite-build`. Pass `false` in a repository with no PHP, with `pest`, `mutate`, `changed-tests` and `integration` also `false`. See [Calling the CI chain](Calling-the-CI-chain.md#a-repository-with-no-php). Added after v0.28.2. |
| `vitest` | boolean | `false` | Run the `vitest` job. |
| `vitest-command` | string | `npm run test:js` | The command it runs after `npm ci`. |
| `vite-build` | boolean | `false` | Run the `vite-build` job. |
| `vite-build-command` | string | `npm run build` | The command it runs after a locked Composer install and `npm ci`. |
| `browser-tests` | boolean | `false` | Run the `browser-tests` job: it installs Chromium for Playwright and runs `browser-tests-command`. Linux only. Off by default, so a caller that leaves it unset sees the job skipped and the chain unchanged. A failing command turns `Chain result` red only for a caller that set it. Added after v0.34.0. |
| `browser-tests-command` | string | `npm run test:browser` | The command it runs after a locked Composer install, `npm ci` and `npx playwright install --with-deps chromium`. It starts whatever server its tests need, such as through Playwright's `webServer` setting; the job starts none. Browsers are cached by `package-lock.json`. Added after v0.34.0. A test that draws a map or canvas with WebGL needs headless Chromium launched with `--enable-unsafe-swiftshader`; that belongs in the caller's browser configuration (Playwright's `launchOptions.args`), not in the job. |
| `compatibility-highest` | boolean | `false` | Run the `compatibility-highest` job: it raises `statamic/cms` and its dependencies to the newest versions the caller's constraint allows, in the runner only, runs `composer show statamic/cms` so the log names the resolved version, then `composer stan` and `composer test`. A caller that lists the dev-only `uams-web/patches-statamic-cms` in `require-dev` has it dropped first, with its `statamic/cms` entry in `patches.json`, since a host never installs it; a caller that does not list it is left as it is. The caller's `composer.json` must define `stan` and `test` scripts. Linux only. Off by default, so a caller that leaves it unset sees the job skipped and the chain unchanged. A failing job turns `Chain result` red only for a caller that set it. Added after v0.35.0. |
| `compatibility-highest-advisory` | boolean | `false` | Make the `compatibility-highest` job advisory. With `compatibility-highest` also `true`, the job carries `continue-on-error`, so a failing leg stays red in its log, with the resolved `statamic/cms` version, and a `::warning::` annotation names it, but the job reads `success` to `Chain result` and to a caller's job that calls the chain, so a caller whose own aggregate reads that job's result stays green. That covers every step of the job, so keep it on Linux. A cancelled leg still fails `Chain result`, and no other job is counted differently. Has no effect while `compatibility-highest` is `false`. Added after v0.38.0; the aggregate behavior is after v0.39.0. |
| `js-mutation` | boolean | `false` | Run the `js-mutation` job: it mutates the caller's JavaScript with StrykerJS and its Vitest runner and fails on an unexplained survivor. Linux only. Off by default, so a caller that leaves it unset sees the job skipped and the chain unchanged. The caller keeps its own `stryker.config.*` and installs `@stryker-mutator/core` and `@stryker-mutator/vitest-runner` as dev dependencies. |
| `js-mutation-paths` | string | `src` | Space-separated directories or files, relative to the repository root, that hold the first-party JavaScript. A pull request or a push mutates the files under them that the change adds, modifies or renames; any other event mutates every tracked file under them. Test files, `node_modules` and vendored copies are skipped. |
| `js-mutation-timeout-minutes` | number | `45` | The most minutes the `js-mutation` job may run. |
| `mutation-smoke` | boolean | `false` | Run the `mutation-smoke` job. |
| `mutation-smoke-command` | string | empty | The command it runs with PCOV loaded, after a locked Composer install. |
| `npm-version` | string | empty | An npm version range installed globally before `npm ci` in the Node jobs. Empty keeps the npm that Node ships. A repository whose `package.json` `engines` require a newer npm than the runner's Node 22 ships (npm 10.9.9 on 2026-12-24) must pass it, such as `^11.10.0`. Without it `npm ci` stops with `npm error code EBADENGINE` and `Required: {"npm":">=11.10.0"}`. The chain does not read `engines.npm` and pick a version, since a range such as `>=11.10.0` has no ceiling and the newest npm may be a major version the repository has never run on. |
| `floor-lint` | boolean | `false` | Run the `floor-lint` job, which parses the shipped PHP files under the supported floor. |
| `floor-lint-php` | string | `8.2` | The PHP version `floor-lint` installs. |
| `floor-lint-command` | string | `php scripts/lint-floor.php` | The command `floor-lint` runs. |
| `download-archive` | boolean | `false` | Run the `download-archive` job, which checks that the GitHub download holds only what the plugin runs. |
| `download-archive-command` | string | `node scripts/check-download-archive.mjs` | The command it runs. |
| `phpcs` | boolean | `false` | Run the `phpcs` job. |
| `phpcs-command` | string | `composer test:phpcs` | The command it runs after a locked Composer install: the WordPress security sniffs. |
| `guard` | boolean | `false` | Run the `guard` job, which fails when a tracked path looks like a secret or personal data. |
| `guard-patterns` | string | empty | Extra extended regular expressions, separated by spaces or newlines, matched against each tracked path without regard to letter case, like the built-in ones. They add to the built-in patterns (`wp-config.php`, `.sql` and `.sql.gz`, `.csv`, `.tsv`, `.xls` and `.xlsx`, `.env` and `.env.<anything>`, `.pem`, `.key`) and never replace them. A tracked `.env.example` is the one name the built-in `.env` pattern lets through. |
| `guard-exclude` | string | empty | Tracked paths the `guard` job skips, each an exact path relative to the repository root (no leading `./`, no pattern), separated by spaces or newlines, with no spaces inside a path. Only the named file is skipped, so a file added beside it still fails, and the log names each path skipped. A named path that is not tracked fails the job, so an exemption cannot outlive its file. |
| `dev-lint` | boolean | `false` | Run the `dev-lint` job, which runs `php -l` on every PHP file under the development PHP. |
| `dev-lint-exclude` | string | empty | Paths `dev-lint` skips, relative to the repository root, with no spaces inside a path. `vendor` and `node_modules` are always skipped. |
| `changed-tests` | boolean | `true` | Run the `changed-tests` job, which runs a pull request's changed test files against the base branch's source and reports each file. It reports and never gates, so only a comparison that could not run fails it. On a push, a schedule or a manual dispatch there is no base to compare, so the job is skipped, starts no runner, and `Chain result` accepts the skip (added after v0.39.7; earlier tags start the job, which passes without comparing). On by default; pass `false` to turn it off, as a suite whose unit tests need a database or host application must. Needs the `pest-testing` skill's `changed-tests-against-base.mjs`. |
| `changed-tests-paths` | string | `tests/Unit` | The test directories `changed-tests` compares, space-separated and relative to the repository root, with no spaces inside a path. Name only directories whose tests run without a host application, such as `tests/Unit tests/Integration`. |
| `changed-tests-exclude` | string | empty | Directories the `changed-tests` job leaves out, space-separated and relative to the repository root, with no spaces inside a path. Use it for a suite the root Pest cannot load that sits below a compared directory, such as `tests/Integration` where `changed-tests-paths` is `tests`. The report names each changed test file left out. Needs a copy of the `pest-testing` skill whose changed-tests-against-base.mjs has `--exclude`; an older copy fails the job. Added after v0.40.0. |
| `spell` | boolean | `false` | Run the `spell` job, which checks spelling with the caller's own cspell, its `cspell.json` and its word lists. On a pull request it checks only the changed files whose names end in `md`, `php`, `js`, `mjs`, `ts`, `vue`, `yml` or `yaml`; on any other event it runs `spell-command`. It installs with `npm ci`, so cspell must be in the caller's `package-lock.json`. Needs no PHP. Linux only. Off by default, so a caller that leaves it unset sees the job skipped and the chain unchanged. See [Turning on optional jobs](Turning-on-optional-jobs.md). |
| `spell-command` | string | `npm run spell` | The command `spell` runs on an event other than a pull request, such as the `spell` script the `spell-check` skill ships. |
| `parallel-safety` | boolean | `false` | Run the `parallel-safety` job, which runs the caller's `check-parallel-safe-tests` script with `php` on a PHP runner. No Composer package is installed, so the script reads only PHP and the test files. It fails, naming this input, when the script does not exist. Linux only. Off by default. |
| `parallel-safety-script` | string | `scripts/check-parallel-safe-tests.php` | The script `parallel-safety` runs, relative to the repository root. It exits 0 when no test is unsafe to run in parallel. |
| `integration` | boolean | `false` | Run the `integration` and `integration-floor` jobs, which run the caller's Integration suite at the current versions and at the supported floor. The caller carries `tests/Integration` and `tests/IntegrationFloor`, each with a `composer.json` and `composer.lock` that names `wp-phpunit/wp-phpunit`, and the Composer scripts `test:integration` and `test:integration:floor`. Added after v0.32.0. |
| `integration-floor-php` | string | empty | With `integration`, the PHP `major.minor` the floor job installs and requires, such as `8.2`. Required when `integration` is `true`. |
| `integration-floor-wordpress` | string | empty | With `integration`, the WordPress `major.minor` the floor job requires, such as `6.8`; the version downloaded is the one `tests/IntegrationFloor/composer.lock` names. Required when `integration` is `true`. |

See [Turning on optional jobs](Turning-on-optional-jobs.md).

## `runner-legs.yml`

| Input | Type | Default | Effect |
| --- | --- | --- | --- |
| `caller-job` | string | `checks` | The id of the caller's job that calls `ci.yml`; its check runs are named `<caller-job> / <job name>`. |

See [Checking runner legs](Checking-runner-legs.md).

<!-- cspell:ignore UAMS PCOV phpcs -->
