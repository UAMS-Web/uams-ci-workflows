The `mutate` job mutates only what a change touches on a pull request or a push, and every PHP file under `mutate-paths` on a scheduled or manually dispatched run. The full pass is the one that catches drift from a dependency or tooling change, so a caller gives its own workflow a schedule.

## What each event mutates

| Caller's event | What is mutated | Timeout input (default) |
| --- | --- | --- |
| `pull_request`, `push` | the PHP files under `mutate-paths` that the change adds, changes or renames, split across `mutate-shards` jobs when it is above 1 | `mutate-timeout-minutes` (`45`, clamped to `360`), for each job |
| `schedule`, `workflow_dispatch` | every tracked PHP file under `mutate-paths`, whatever `mutate-shards` is | `mutate-full-timeout-minutes` (`180`) |
| any other event, or a pushed commit with no parent | everything `composer mutate` covers | `mutate-timeout-minutes` |

A pull request or push that changes no PHP file under `mutate-paths`, or whose changed files produce no mutants, passes with a line saying there was nothing to mutate. A shard of a split pass that produces no mutants passes the same way only when every file it names carries a `@pest-mutate-ignore` marker; one that names an unmarked file fails.

## Steps

1. **Add a schedule to the caller's workflow.** The caller template carries one commented out:

   ```yaml
   on:
     pull_request:
     push:
       branches: [main]
     workflow_dispatch:
     schedule:
       - cron: '17 7 * * 1'
   ```

   A schedule runs on the default branch, and GitHub disables it after 60 days without repository activity.

2. **Give the full pass enough time.** Raise `mutate-full-timeout-minutes` when the full pass outgrows 180 minutes, and `mutate-timeout-minutes` when a single changed file is large enough to outgrow 45 (a file of about 3,800 mutants has).

3. **Split a long full pass, or a pull request that changes large files, into shards.** `mutate-shards` splits a scheduled or dispatched run across that many jobs, and a pull request or a push's changed files too. Each shard mutates its own share of the PHP files under `mutate-paths`, balanced by file size, under `mutate-full-timeout-minutes`.

   ```yaml
   with:
     mutate-shards: 4
     mutate-full-timeout-minutes: 120
   ```

   The count is clamped to the number of files and to 100. A count of one, whether it is the default or the result of clamping because `mutate-paths` selects a single PHP file, still mutates only the PHP files under `mutate-paths`, which is how to confirm one file or one directory without a full pass (clamped plans fixed after v0.23.3, the default count after v0.26.0). A run whose `mutate-paths` hold no tracked PHP file fails in the planning step. A pull request or a push splits the PHP files it changes the same way, across at most that many jobs and never more than it changes, each under `mutate-timeout-minutes` (added after v0.29.2). A pull request that changes fewer than two files, or `mutate-shards: 1`, runs one job as before. Each shard's check is named `... (ubuntu-latest, shard <n> of <count>)`.

4. **Run mutation without it gating merges.** Where the score is not yet expected to pass, `mutate-advisory: true` runs the job, every shard of it, and keeps its result out of `Chain result` and out of the caller's call job. Each shard's check still reports its own status, so a failing shard shows as failed with its annotation, while its result reads `success` to `Chain result` and to a caller's aggregate job. A shard that runs out of time counts as failing, from v0.28.1. A required check on `checks / Chain result`, or on a caller job that needs the call, then stays green while the score is red. The other mutation jobs still gate: `mutate-plan`, `mutate-coverage`, and the two annotation checks, `mutate-ignore` and `mutate-ignore-breadth`.

   ```yaml
   with:
     mutate-advisory: true
   ```

5. **Check out the submodules the tests need.** Name their paths in `mutate-submodules`, and the `mutate` job checks out those submodules, at depth 1, and no others. Without them, every mutant their tests cover counts as untested. `mutate-submodules-recursive: true` adds the submodules nested inside the named ones. A private submodule needs a token that reads it, passed as the `mutate-submodules-token` secret; the job's own token reads only the calling repository.

   ```yaml
   with:
     mutate-submodules: content users
   secrets:
     mutate-submodules-token: ${{ secrets.CONTENT_SUBMODULE_TOKEN }}
   ```

   `CONTENT_SUBMODULE_TOKEN` stands for whatever the caller names its secret. Pass it by name: `secrets: inherit` cannot supply it. The token reaches git for that one step and is not written to disk, so the caller's scripts, Pest and the mutants cannot read it.

   Steps 4 and 5 need a pin after v0.14.0.

6. **Stand up WordPress where the pass boots it.** A `composer mutate` that runs the Integration suite needs a database, a WordPress tree and the suite's own packages. `mutate-wordpress: true` sets them up before `composer mutate`, with the `wordpress-integration` action described under [Jobs](Jobs.md#wordpress-integration-environment). It needs a pin after v0.17.0.

   ```yaml
   with:
     mutate: true
     mutate-paths: includes
     mutate-wordpress: true
   ```

   A suite with its own switch for the install shape takes it through `mutate-wordpress-env`; a suite that follows `wp-phpunit` takes `mutate-wordpress-multisite`. One call mutates on one shape.

   ```yaml
     mutate-wordpress-env: |
       MY_PLUGIN_TESTS_SINGLE_SITE=1
   ```

   The mutants share one database, so leave `--parallel` out of a `composer mutate` that boots WordPress unless the suite gives each process a database of its own. Composer passes `--path` to every Pest command in the script, so a script with several commands mutates the changed files once for each of them on a pull request, a push or a shard. The `Check the mutation run` step reads the first command's summary only, so for such a script a timed-out mutant in a later command passes; read each `Mutations:` line the `Report the leg` step prints.

7. **Run the suite once for every shard.** Each shard otherwise starts with the plugin's serial run of the whole suite under coverage, and sharding divides the mutants but not that run. `mutate-shared-coverage: true` adds one coverage job to a scheduled or dispatched run: it runs the suite under coverage once, merges the reports into one, and uploads it. Every shard downloads that report, exports its path as `PEST_MUTATE_COVERAGE_REPORT` and the seconds one serial run of the suite takes as `PEST_MUTATE_SUITE_SECONDS` (`mutate-coverage-suite-seconds`, or an estimate from the coverage commands), and runs the mutation phase against it, so no shard runs the suite. It needs a Pest mutate plugin that loads an existing report and leaves it in place (UAMS-Web/patches-pest-plugin-mutate#138), and a pin after v0.18.0.

   ```yaml
   with:
     mutate-shards: 20
     mutate-shared-coverage: true
     mutate-coverage-command: vendor/bin/pest --parallel --exclude-group=serial --coverage-php="$MUTATE_COVERAGE_OUT"
     mutate-coverage-serial-command: vendor/bin/pest --group=serial --coverage-php="$MUTATE_COVERAGE_OUT"
   ```

   Each command writes its report to the path the job puts in `MUTATE_COVERAGE_OUT`, and a command that exits 0 without writing one fails the job, naming the path. The merge fails when it holds fewer tests than the reports held together, which is what a test run by both commands would cause. The coverage job takes the `mutate` job's WordPress, submodule and PCOV setup, so the suite runs as it does in a shard. A pull request or a push mutates changed files, which a report built for another commit cannot serve, so those runs leave every job as it was. A shard whose download fails stops with the report's path in the message and never mutates without coverage.

8. **Read which files hold the mutants that did not die.** Every `mutate` shard, passing or failing, uploads its whole log as the artifact `mutate-log-<shard number>` and writes a table to its job summary with one row per file: the untested (surviving), uncovered and timed-out mutants it holds, and a total. A run with none shows no rows. A full pass therefore needs no second run to list them. It needs a pin after v0.19.2 and no input. Below it, a second table lists every file the shard mutated, with its mutant total, its tested, untested, uncovered and timed-out counts and its score, so a file with no survivors shows as a clean row. A file the shard selected that has no mutants in the log is listed as not measured, and a log from the compact printer says the per-file totals are not available. The chain does not report which test file killed each mutant: Pest prints a tested mutant as its line and mutator alone, so a closing record states the killing files as not measured. It needs a pin after v0.20.0 and no input.

   Pest names each untested and uncovered mutant, with its file and line, in the closing lines of its output, and a timed-out one under the heading of its file. With `uams-web/patches-pest-plugin-mutate` v1.8.0 or later it also names each timed-out mutant in those closing lines, and the table reads them from there (added after v0.41.0). On an older package, when a Pest printer in compact mode leaves a timed-out mutant without a file, a note under the table gives how many, and the artifact holds the log either way. The table reads the log and changes nothing about what fails a run.

9. **Prove what the pass ran from its own log.** Each `mutate` shard prints the Pest and `pest-plugin-mutate` versions beside PHP and PCOV, and its `Report the leg` step prints the base-suite duration, the mutation duration and their ratio. A ratio near 1 says the mutants did not run. The check is named `Mutation score (full pass, with PCOV)` on a scheduled or dispatched run and `Mutation score (changed files, with PCOV)` on a pull request or a push. A step compares the working tree with how it was before the run and fails, naming each path, when the run changed a tracked file or added one; a caller whose setup already leaves paths behind gets a warning for those and no failure. `Check the mutation run` lists each untested and uncovered mutant once, in Pest's own output with its diff, and prints a count where the checker's second copy was. It needs a pin after v0.19.2.

10. **Run only the mutation jobs.** A caller that wants no lint, unit or other job calls `mutate.yml`, the workflow the `mutation` job of `ci.yml` calls, from a workflow of its own. It takes the same `mutate*` inputs as `ci.yml`, with the same defaults, and the `mutate-submodules-token` secret. It starts none of `pint`, `rector` or `phpstan`, so a mutation-only caller runs the pass without waiting for them, and its checks read `<caller job> / <check name> (<operating system>)`. It needs a pin after v0.21.0.

   ```yaml
   jobs:
     mutation:
       uses: UAMS-Web/uams-ci-workflows/.github/workflows/mutate.yml@<tag or full commit hash>
       with:
         mutate: true
         mutate-full-timeout-minutes: 240
       secrets:
         mutate-submodules-token: ${{ secrets.MUTATION_SUBMODULES_TOKEN }}
   ```

**Note:** `mutate: false` skips the job on every event, and the `mutate-ignore` job with it unless `mutate-ignore: true`. See [Inputs](Inputs.md).

## Shortening a changed-files run

A pull request or a push otherwise starts with the plugin's run of the whole suite under coverage, even for a one-line change. `mutate-changed-coverage-command` runs only the test files that cover the changed files:

```yaml
with:
  mutate-shared-coverage: true
  mutate-changed-coverage-command: vendor/bin/pest --parallel --coverage-php="$MUTATE_COVERAGE_OUT"
```

1. Each full pass keeps its coverage report in the Actions cache. It needs `mutate-shared-coverage: true` and the schedule or dispatch of the full pass, on the default branch and on any other branch whose pull requests should use it.
2. A changed-files run restores the newest report its branch can read and uses it only to choose test files: those that ran any line of a changed file, plus the test files the change touches, plus every test file changed between the commit the report was built on and the change's base (a test that gained a `covers()` after the report, say, which the report cannot name). A file of either kind that no suite of `phpunit.xml` holds is left out.
3. The command runs with `--configuration` naming a copy of `phpunit.xml` (or `phpunit.xml.dist`) whose one suite lists those files, and writes its report to `MUTATE_COVERAGE_OUT`. Mutants are matched against that report, so the line numbers are the pull request's own.

The log names the cache entry and the commit the report was built on, then every test file chosen. The log also counts the test files added because they changed since the report was built. The run takes the plugin's own initial suite, and says why, when no report is in the cache, the cache entry does not name a commit, that commit is not in the checkout and cannot be fetched (the job fetches it from `origin`, which a job that sets `mutate-submodules` may not be able to do on a private repository, since its checkout keeps no credentials), the report cannot be read, it names a test class with no file in the checkout (such as one renamed since), no test file is chosen, there is no PHPUnit configuration, the chosen tests fail, or their coverage reaches no line of a changed file that has lines to reach. GitHub drops a cache entry nothing has read for seven days, so a weekly full pass with no pull request in between can leave none.

**To have the run report a file in place of running the whole suite**, pass `mutate-changed-report-uncovered: true` (added after v0.31.0). On a suite too large to finish inside the job's time limit, the whole-suite run above only spends the limit and reports nothing. With the input on, each of those cases leaves the files unmutated and prints the reason: the job lists each file in its summary, raises a warning, and passes. **A passing job then says nothing about a file it lists**, so read the warning. Where the chosen tests reach some changed files and not others, the ones reached are still mutated. A run that cannot name its tests leaves every changed file of the shard out. Chosen tests that fail, or a command that runs out of time, fail the job instead (added after v0.41.0): the error says that nothing was mutated and names the changed files and any failing test the command printed. A selection with no test to run, such as one whose tests are all in an excluded group, still only warns. With `mutate-advisory: true` that red check does not fail the workflow run. A command that cannot start, or a `phpunit.xml` that is not XML, still fails the job.

A test that did not reach a changed file when the report was built, that has not changed since, and that the change does not touch, is not chosen (a test that reaches the file only because a source file changed since the report is one): a mutant only it would kill is reported as untested or uncovered, never as killed. Under a `composer mutate` that runs covered-only, a line only such a test reaches is not mutated at all. Leave `--parallel` out of a suite that cannot run in parallel. It needs a Pest mutate plugin that loads an existing report (UAMS-Web/patches-pest-plugin-mutate#138).

## Reference

- [Inputs](Inputs.md): `mutate`, `mutate-paths`, `mutate-timeout-minutes`, `mutate-full-timeout-minutes`, `mutate-shards`, `mutate-advisory`, `mutate-submodules`, `mutate-submodules-recursive`, the `mutate-submodules-token` secret, `mutate-wordpress` with its `-version`, `-multisite`, `-database-image` and `-env` inputs, and `mutate-shared-coverage` with the `mutate-coverage-command`, `-serial-command` and `-timeout-minutes` inputs.
- [Jobs](Jobs.md#pcov): how the job loads PCOV.
- [Troubleshooting](Troubleshooting.md): the errors the shard planner, the coverage job, the `mutate` job and the `wordpress-integration` action print.

<!-- cspell:ignore PCOV -->
