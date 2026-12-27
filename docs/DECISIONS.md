# Decision log

The canonical record of why the project is the way it is: the reasoning and the rejected alternatives behind decisions that have closed. It guards against silently reopening a settled decision.

**Consult it before acting.** Before proposing a change, reopening a question or picking an approach, check here first. The path under consideration may already be a decided-and-recorded one, or an explicitly rejected one. If it is, follow the record, or make the case to revisit it.

**When a decision closes, record the verdict in both places.** Capture the what, the why and the rejected alternatives here (the cross-ticket index) and in the GitHub issue's `## Decision` section (the per-ticket record), keeping the two consistent. Put the full reasoning in the relevant `docs/` companion when the decision touches a documented area. The issue tracker stays the system of record for a single ticket's status.

## How to add an entry

Entries run oldest first, one per closed decision, so a new entry is appended to the end of the file. Keep it terse; the companion or the issue carries the depth.

Every entry heading is `## YYYY-MM-DD`, a space, and a short title. Leave exactly one blank line above each heading. The check (`decision-log` skill) fails on a heading dated earlier than the one before it, and on a heading that sits directly under the previous line.

```markdown
## YYYY-MM-DD <short decision title> (<#issue or area>)

**Decision.** <what was decided, in a sentence or two>

**Why.** <the reasoning that settled it>

**Rejected.** <the alternatives considered, and why each lost>

**Companion.** <link to the docs/ companion or the GitHub issue holding the full reasoning>
```

## 2026-11-14 Publish `guard` and `dev-lint` as an additive port, not the template wholesale (#55)

**Decision.** `.github/workflows/ci.yml` gains the `guard` and `dev-lint` jobs, their four inputs (`guard`, `guard-patterns`, `dev-lint`, `dev-lint-exclude`), and their entries in the `result` job's `needs:` and switched-off list. The `mutate-ignore` input (#40, #48) and the per-job PHP pin reading (#30) stay as published. The template in `UAMS-Web/uams-claude-skills` is brought to match through UAMS-Web/uams-claude-skills#752, not the other way round.

**Why.** The template and the published file differ by 610 lines in both directions, so a byte-for-byte copy of the template would remove the published `mutate-ignore` input (a caller passing it would fail at startup) and swap in a separate `php-version` job nobody here has reviewed. The port is additive: no published input or job changes, so it ships as a minor release.

**Rejected.** Publishing the template wholesale: it drops `mutate-ignore` and brings the `php-version` restructure unreviewed. Adding `mutate-ignore` to the template first, then publishing it wholesale: byte-identical at once, but it waits on a change in another repository and still takes the restructure. The identical-copy criterion on #55 is therefore met after #752, not by this change.

**Companion.** UAMS-Web/uams-ci-workflows#55 and UAMS-Web/uams-claude-skills#752.

## 2026-12-11 A changed-files `mutate` run loads the base branch's latest full-pass report (#163)

**Decision.** Each scheduled or dispatched full pass keeps the coverage report it builds beyond one day, and a pull request's or push's changed-files run downloads the newest one for its base branch. A run that cannot get it runs its own initial suite and says so. The build is #162.

**Why.** It costs no extra suite run per pull request, where the documented full coverage run of `UAMS-Web/uams-statamic` is about 89 minutes on 4 CPUs. The accepted limit: the report predates the pull request's own test changes, so a test the pull request adds is not in it, and the job prints the commit the report was built on.

**Rejected.** A coverage job on every pull request: always current, but each pull request pays a full coverage run, which would likely hit its own time limit on that suite. Mutating covered tests only: builds no report, but depends on the caller's `covers()` discipline, which has not been measured.

**Companion.** UAMS-Web/uams-ci-workflows#163 and UAMS-Web/uams-ci-workflows#162.

## 2026-12-11 A changed-files `mutate` run uses the full-pass report only to choose its tests (#162)

**Decision.** A changed-files run reads the base branch's newest full-pass report to pick the test files that ran a changed file, adds the test files the change touches, collects coverage from those under the caller's `mutate-changed-coverage-command`, and mutates against that fresh report. The report is kept in the Actions cache. This replaces the loading of the base report described by the #163 entry.

**Why.** A mutant's tests are picked by line number, so a report built on another commit reads added lines as uncovered and runs the wrong tests for moved ones. The cache, unlike another run's artifact, needs no `actions: read`, which a reusable workflow cannot request without failing callers that do not grant it. The accepted limit: a test that did not reach a changed file when the report was built, and that the change does not touch, is not chosen.

**Rejected.** Loading the base report as it stands (the #163 design): wrong results on any change that moves a line. Coverage from the whole suite on each pull request: about 89 minutes on 4 CPUs for `UAMS-Web/uams-statamic`. Passing the chosen files as arguments: Paratest takes one path.

**Companion.** UAMS-Web/uams-ci-workflows#162 and UAMS-Web/uams-ci-workflows#163.

## 2026-12-25 The release-bump App token step reads the Client ID from a new variable (#239)

**Decision.** Both token steps of `release-bump.yml` pass `client-id` to `actions/create-github-app-token`, read from a new organization variable named by a new `client-id-variable` input (default `RELEASE_BUMP_APP_CLIENT_ID`). The `app-id-variable` input and `RELEASE_BUMP_APP_ID` are retired by the build, which is #237. The private key secret is unchanged.

**Why.** The action marks `app-id` deprecated with the message "Use 'client-id' instead." and its README documents `client-id` as the input. The Client ID is not secret, and the one manual step is adding a variable. Order matters: the variable must exist before the workflow change merges, or the token step has no id to read.

**Rejected.** Keeping `app-id` and pinning the action: no manual step and no input change, but the deprecation warning stays in every run, the pin is a thing to maintain, and a later bump reopens the question. `@v3` already resolves to a release (v3.5.0) that accepts `app-id`, so nothing is failing in the meantime.

**Companion.** UAMS-Web/uams-ci-workflows#239 and UAMS-Web/uams-ci-workflows#237.

## 2026-12-25 A changed-files `mutate` run also runs the test files changed since the base report (#245)

**Decision.** A changed-files run reads the commit the restored base report was built on (the cache key already carries it), and adds to the chosen test files every test file changed between that commit and the base branch's tip. The test files the change touches are still added, and the report still picks the rest. When the report's commit cannot be fetched, the run falls back as today and runs its own initial suite. The build is #243.

**Why.** The report answers for a test only as the test stood when the report was built, so the tests it cannot speak for are the ones changed since. A test that gained `covers()` after the report, as `OrphanedAncestorResolverTest` did on `UAMS-Web/uams-statamic#2410`, is in that set, and the run now chooses it. It needs no parsing of `covers()` in the chain and nothing from the caller, and it costs no extra coverage run. The accepted limits: a busy week since the last full pass adds test files to the run, and a test that has not changed but now reaches a changed class through a source change since the report is still not chosen, which is the limit the #162 entry already records.

**Rejected.** Reading `covers()` in the checkout: independent of the report's age, but the chain would parse the Pest function, the attribute and the docblock forms, and a form it misses fails the way the bug does, silently. A caller command that lists extra tests: no parsing in the chain, but each caller supplies and maintains one. Rebuilding the report on a push that changes test declarations: a full coverage run each time (about 89 minutes on 4 CPUs for `UAMS-Web/uams-statamic`), and a pull request inside the rebuild window still misses.

**Companion.** UAMS-Web/uams-ci-workflows#243 and UAMS-Web/uams-ci-workflows#245.

## 2026-12-27 Jobs of a few seconds share a runner, and a job with nothing to do starts none (#273)

**Decision.** The checks of `synced-files`, `no-emoji`, `no-em-dashes` and `aggregate-needs` are named steps of one job, `tracked-files`, each run whether or not an earlier one failed. `pint` no longer waits for the synced files check. `changed-tests` starts only on a pull request, `mutate-coverage` only on a full pass that shares its report, and `mutate-plan` not on a changed-files run with `mutate-shards` at 1, whose one fixed plan `mutate` then uses itself.

**Why.** Each of these jobs took three to ten seconds and waited for a runner of its own. #174 kept `changed-tests` running on a push for a caller whose `needs:` reads its result; such a caller reads the call job, which a skipped job inside it does not fail, and `result` accepts the skip under the job's own condition and no other.

**Rejected.** Keeping four jobs and one shared checkout: a job cannot share another's runner. Stopping at the first failed step: a run would report one fault where it reported four. Accepting the old job names in `all-platform-jobs` and `windows-jobs` as the new one: a second name for one job that nothing would ever retire, so an old name fails and says what to write.

**Companion.** UAMS-Web/uams-ci-workflows#273.
