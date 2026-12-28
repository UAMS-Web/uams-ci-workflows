The jobs of `ci.yml`, the runners each is classified for, and the PHP and PCOV setup they share. Each job's `# Legs:` line in [`.github/workflows/ci.yml`](https://github.com/UAMS-Web/uams-ci-workflows/blob/main/.github/workflows/ci.yml) states its classification and the evidence for it; the code-quality skill's "Which jobs run on which operating system" section in `UAMS-Web/uams-claude-skills` holds that evidence. A job with no recorded evidence is classified for all three. The classification says which runners a job can run on, not which it does: a caller that passes no leg input gets `ubuntu-latest` only for every job, and `linux-only: false` runs each job on the runners named here (see [Choosing runners for each job](Choosing-runners-for-each-job.md)). A row that reads `ubuntu-latest` stays there whatever the inputs say.

## The chain

| Job id | Check name | Runners | Switched by |
| --- | --- | --- | --- |
| `composer-validate` | Composer validate (composer.lock freshness) | Linux only | `php-checks` |
| `tracked-files` | Tracked files (synced copies, emoji, em dashes, aggregate needs) | Linux only | always on |
| `pint` | Pint | Linux only | `php-checks` |
| `rector` | Rector | Linux only | `php-checks` |
| `phpstan` | PHPStan | Linux only | `php-checks` |
| `mutation` | Mutation (calls `mutate.yml`; holds the five jobs below) | none of its own | `mutate` or `mutate-ignore` |
| `mutate-ignore` | Mutation annotations (none inert) | Linux only | `mutate` or `mutate-ignore` |
| `mutate-ignore-breadth` | Mutation annotations (breadth) | Linux only | `mutate` |
| `mutate-plan` | Plan the mutation shards | `ubuntu-latest` only | `mutate`; on a changed-files run only when `mutate-shards` is not `1` |
| `mutate-coverage` | Coverage report for the mutation shards | `ubuntu-latest` only | `mutate` with `mutate-shared-coverage`, on a scheduled or dispatched run only |
| `mutate` | Mutation score (changed files or full pass, with PCOV) | `ubuntu-latest` only, whatever the inputs | `mutate` |
| `pest` | Pest | all three | `pest` |
| `encoding-guard` | Encoding guard | Linux only | `encoding-guard` |
| `vitest` | JS unit tests | all three | `vitest` |
| `vite-build` | Vite build | Linux only | `vite-build` |
| `browser-tests` | Browser tests | Linux only | `browser-tests` |
| `compatibility-highest` | Compatibility highest statamic/cms | Linux only | `compatibility-highest` |
| `js-mutation` | JavaScript mutation | Linux only | `js-mutation` |
| `mutation-smoke` | Mutation tooling smoke | all three | `mutation-smoke` |
| `floor-lint` | Floor lint (PHP `floor-lint-php`) | Linux only | `floor-lint` |
| `download-archive` | Download archive | Linux only | `download-archive` |
| `phpcs` | phpcs (WordPress security sniffs) | Linux only | `phpcs` |
| `guard` | Guard against tracked secrets or personal data | Linux only | `guard` |
| `dev-lint` | PHP lint (development PHP) | Linux only | `dev-lint` |
| `changed-tests` | Changed tests against base | Linux only | `changed-tests`, on a pull request only |
| `spell` | Spell check | Linux only | `spell` |
| `parallel-safety` | Parallel-safe tests | Linux only | `parallel-safety` |
| `integration` | Integration | Linux only | `integration` |
| `integration-floor` | Integration floor | Linux only | `integration` |
| `result` | Chain result | `ubuntu-latest` | runs unless the whole run is canceled |

A check name is followed by its runner, `(<operating system>)`, and a mutation shard adds `, shard <n> of <count>`. Called from a caller's `checks` job, each reports as `checks / <check name> (<operating system>)`. The five mutation jobs sit inside the `mutation` call job, which `ci.yml` runs after `rector` and `phpstan`, so their checks read `checks / Mutation / <check name> (<operating system>)`. Since v0.22.0 `mutate-ignore` and `mutate-plan` wait for `rector` and `phpstan` as well, where before only `mutate` and `mutate-coverage` did.

## Order

The jobs start side by side. Only `mutation` waits, for `rector` and `phpstan`, and `mutation-smoke`, for `rector`: a mutation run is the longest job, and a fault either of the two reports usually changes the code it would mutate. `result` waits for every job.

A red `pint`, `rector` or `phpstan` therefore no longer keeps `pest` and the other jobs from running, so one run reports more of what is wrong and uses more runner time when one of them fails. Added after v0.39.7: earlier tags ran `composer-validate`, `pint`, then `rector` and `phpstan`, then `pest` and the rest, each waiting for the one before.

## Tracked files

`tracked-files` runs the checks that only read tracked files, each as a step of its own name, so the run asks for one runner instead of one for each check:

| Step | What fails it |
| --- | --- |
| Synced files (no hand-edited rules or skills) | a synced rule or skill edited by hand |
| Workflow copies | a copy of a shared workflow that differs from its template |
| Registered patches | a patch a locked `uams-web/patches-*` package declares and `patches.lock.json` does not record |
| No emoji in durable records | a banned glyph in prose |
| No em dashes in durable records | an em dash outside the rule's carve-outs and the recorded baseline |
| Aggregate needs | a job missing from the `needs:` list of `CI`, or a required check name no job reports |

Every step runs whether or not an earlier one failed, so one run reports every fault, and any fault fails the job and `Chain result`. No job waits for this one. Added after v0.39.7: earlier tags ran these as the four jobs `synced-files`, `no-emoji`, `no-em-dashes` and `aggregate-needs`, and `pint` waited for `synced-files`. A leg input that still names one of the four fails the job ([Troubleshooting](Troubleshooting.md#a-leg-input-names-a-job-that-is-now-a-step)).

## Annotation breadth

Two jobs check the `@pest-mutate-ignore` annotations. `mutate-ignore` reads each marker's text and fails on one that cannot apply. On a pull request it also fails a marker the change adds or edits that has no owner line, judged against the pull request's base commit; a push or a scheduled run judges no owner. `mutate-ignore-breadth` runs the `pest-testing` skill's `check-mutate-ignore-breadth.php`, which counts the mutants each annotation removes with the installed mutation plugin, and fails on an annotation that removes no mutant, one that removes more than one mutant of a mutator it names, a bare marker that removes any, or a mention of the marker outside an annotation that removes any. It also fails when it cannot measure: the plugin is not installed, one of its controls fails, a file holding the marker does not parse, or there is no PHP file under the paths. A finding listed in the caller's `tests/mutate-ignore-breadth.baseline.json` passes, and a baseline entry that no longer occurs fails, so the baseline can only shrink.

`mutate-ignore-breadth` runs whenever `mutate` does and needs no other input. It is Linux only, so it runs on `ubuntu-latest` unless `all-platform-jobs` or `windows-jobs` names it. It scans the paths in `mutate-ignore-paths`, or, when that is empty, whichever of `app`, `src`, `includes` and `tests` exist plus each existing entry of `mutate-paths` (a pathspec exclusion or an entry that names nothing is left out with a notice). A missing script fails the job when the caller has the `pest-testing` skill, lists the script in its sync manifest or has a breadth baseline. Restore the script from the skill. An empty or unreadable script also fails. Callers without any of these markers or the script still receive a notice and skip installation. Its timeout is `mutate-ignore-breadth-timeout-minutes` (default `60`), because the check takes more than 15 minutes on a large repository. Added after v0.29.1.

`mutate-ignore` is Linux only after v0.39.7; through v0.39.7 it is classified for all three. On Windows the check also refuses a marker at the end of a code line, which has no effect in a mutation run there. The chain mutates on Ubuntu, where that marker applies. A repository whose developers run mutation on Windows can keep that finding by naming the job in `windows-jobs`.

## Chain result

`result` needs every job and runs whatever they reported, except in a canceled run, where it ends as `cancelled` without a runner (added after v0.39.7; earlier tags waited for one). It prints each needed job and its result, and fails unless each one succeeded. A `skipped` result is accepted only for a job whose input switched it off, and for `changed-tests` on an event that is not a pull request; `skipped` for any other reason, and `cancelled`, fail it. A caller's `CI` job needs the call, so `CI` passes only when `Chain result` did ([Calling the CI chain](Calling-the-CI-chain.md)).

## PHP version

Each PHP job reads `config.platform.php` from the calling repository's `composer.json` and installs its `major.minor`:

- A repository pinned to `8.3.x` (for example `8.3.0`) runs on PHP 8.3.
- A repository with no pin runs on PHP 8.4, and the job prints `No config.platform.php in composer.json; installing the default PHP 8.4.`
- A pin that is not a version of the form `major.minor` or `major.minor.patch` fails the job ([Troubleshooting](Troubleshooting.md#the-php-pin-is-not-a-version)).

The jobs that install PHP through the caller's `./.github/actions/setup` pass the minor as that action's `php-version` input, which the action must accept. `shivammathur/setup-php` installs the newest patch of a minor and cannot install a given patch, so the pin sets the minor only; each job prints `PHP pinned: <pin>, installed: <version>` and raises a warning annotation when the two differ. Two jobs are the exception and install the floor, not the development PHP: `floor-lint` installs `floor-lint-php`, and `integration-floor` installs `integration-floor-php`.

## PCOV

The `mutate`, `mutate-coverage` and `mutation-smoke` jobs load PCOV themselves, with a `shivammathur/setup-php` step after the caller's setup action, and fail when `pcov` is not loaded. The caller's setup action therefore needs no `coverage` input; one that declares only `php-version` is enough.

## WordPress integration environment

The composite action [`.github/actions/wordpress-integration`](https://github.com/UAMS-Web/uams-ci-workflows/tree/main/.github/actions/wordpress-integration) stands up what a WordPress Integration suite needs, on Linux, in the job that uses it:

- a `mysql` or `mariadb` container on `127.0.0.1` (a composite action cannot declare `services:`);
- WordPress, at the version of `wp-phpunit/wp-phpunit` in the suite's `composer.lock` unless one is named, in `$RUNNER_TEMP/wordpress`;
- the Composer setup under `tests/Integration`;
- `WP_TESTS_ABSPATH`, `WP_TESTS_DB_HOST`, `WP_TESTS_DB_NAME`, `WP_TESTS_DB_USER` and `WP_TESTS_DB_PASSWORD`, with `WP_MULTISITE` when the install shape is named and any variable the caller adds.

The `mutate` job uses it when `mutate-wordpress` is `true`, and the `integration` and `integration-floor` jobs use it when `integration` is `true`. A caller's own integration job can use it too, after its checkout and its PHP and Composer setup, pinned to the tag the call is pinned to:

```yaml
      - uses: UAMS-Web/uams-ci-workflows/.github/actions/wordpress-integration@<tag>
        with:
          multisite: ${{ matrix.mode == 'multisite' }}
      - run: composer test:integration
```

| Input | Default | Effect |
| --- | --- | --- |
| `integration-path` | `tests/Integration` | The directory of the suite's own Composer setup. |
| `wordpress-version` | empty | The WordPress version; empty reads it from the lock. |
| `multisite` | empty | `true` exports `WP_MULTISITE=1`, `false` exports `WP_MULTISITE=0`, empty exports neither. `false` does not override a suite that defines `WP_TESTS_MULTISITE` or `MULTISITE` as true. |
| `env` | empty | More variables, one `NAME=value` a line, exported last. The log shows them, so they are not for secrets. |
| `database-image` | `mysql:8.0` | The image of the database container. |
| `database-name` | `wordpress_tests` | The database, which the suite's installer empties. |
| `database-user` | `root` | The user the suite connects as. Another user is created with privileges on that database alone. |
| `database-password` | empty | That user's password. Empty is allowed for `root` only. It is not a secret: the container ends with the runner. |
| `database-port` | `3306` | The port on `127.0.0.1`. |

The action needs a pin after v0.17.0. It sets up no licensed plugin and no plugin outside the suite's Composer setup; a caller that needs one adds its own step.

## What a caller carries

Every job checks out the caller's repository, so the caller supplies the setup action, the synced `.claude/skills/` scripts the jobs run, the Composer scripts `test:pint`, `test:refactor`, `stan`, `test` and `mutate`, and `tests/skip-baseline.json` for the `pest` job. A job switched off needs none of its own, and an optional job adds what its input names, such as `test:phpcs` for `phpcs` ([Turning on optional jobs](Turning-on-optional-jobs.md)). See [Calling the CI chain](Calling-the-CI-chain.md#1-carry-what-the-jobs-check-out).

<!-- cspell:ignore UAMS PCOV phpcs phpstan shivammathur -->
