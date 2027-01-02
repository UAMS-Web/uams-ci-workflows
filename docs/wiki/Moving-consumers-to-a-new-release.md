`release-bump.yml` moves every consumer of an organization Composer package to a new release of it. When the package publishes a release, the workflow waits for Packagist to list the version, finds every non-archived repository of the organization whose default-branch `composer.json` requires the package, and files an issue and opens a pull request in each. It never merges.

It was added after `v0.36.0`.

## Before adding the caller

The workflow mints an installation token of the organization GitHub App with `actions/create-github-app-token`, because a pull request opened with the default token does not run CI. The App is created by a person (UAMS-Web/uams-claude-skills#1311). It needs **Contents**, **Issues** and **Pull requests** write on the consumers, and **Projects** write on the organization.

Store the App's Client ID (shown on the App's page, not the numeric id) as an organization variable named `RELEASE_BUMP_APP_CLIENT_ID` and its private key as an organization secret named `RELEASE_BUMP_APP_PRIVATE_KEY`, or pass other names in `client-id-variable` and `app-private-key-secret`. The caller passes `secrets: inherit`, so no key is named in a caller.

**The App as created (2026-12-25).** It is an organization-owned GitHub App named `UAMS Web Release Bump`, installed on all repositories of the organization, present and future. It holds only these permissions, and its webhook is off:

| Scope | Permission | Access |
| --- | --- | --- |
| Repository | Contents | Read and write |
| Repository | Issues | Read and write |
| Repository | Pull requests | Read and write |
| Repository | Metadata | Read-only, set by GitHub |
| Organization | Projects | Read and write |

The variable and the secret are visible to all repositories of the organization.

**The workflow does not read `RUN_REMOTE_CI`.** It is release automation that runs once per release, not a check, so a private package repository gets its bump work on a release without setting anything, and turning the variable off does not stop it. To stop it, remove the `release` trigger from the package's caller. The key is held only in the secret; it is not stored in any repository or file.

## The caller

Put it in the package's own repository.

```yaml
name: Release bump

on:
  release:
    types: [published]

jobs:
  release-bump:
    uses: UAMS-Web/uams-ci-workflows/.github/workflows/release-bump.yml@<tag>
    secrets: inherit
    with:
      issue-only-repositories: uams-statamic
```

A pre-release files nothing. `package` defaults to `uams-web/<repository name>`.

## What each consumer gets

The constraint is rewritten to the release:

| Constraint | Becomes |
| --- | --- |
| `>=0.4.1 <1.0.0` | `>=0.4.2 <1.0.0` (the floor moves) |
| `^0.4.1` | `^0.4.2` |
| `0.4.1` | `0.4.2` |
| `^0.4.1`, release `0.5.0` | `^0.5.0`, and the issue says the move crosses a minor |
| at or above the release already | nothing is filed |

Then `composer update <package> --with-dependencies --no-install` runs on a runner with the consumer's PHP (`config.platform.php`, else 8.4). The lock may move only that package and the packages it requires. When it moves anything else, the issue says which packages, and no pull request is opened. The same holds for a constraint of a shape the table does not cover, a consumer with no `composer.lock` and a failed update.

## Consumers with patches

This workflow does not rebuild `patches.lock.json`. A consumer that carries one gets a pull request only when the update cannot change that file: no package the update moves is patched, supplies a listed patch, declares patches of its own or is a `patches-*` package. Otherwise it gets the issue only, which names the packages. A file the workflow cannot read counts as one that may change.

A release of a `patches-*` package gets an issue only in every consumer.

## Earlier releases

When a release files or finds its issue or pull request in a consumer, the workflow closes its own open issue and pull request there for each earlier release of the same package, with a comment naming the newer one. Only what the App opened is closed. A pull request holding a commit the workflow did not make is left open, as is the issue it closes, and the job summary names it. A release published after a newer one closes nothing. The branches are left in place. It never merges.

Each issue is of type Task, carries the `afk` and `dependencies` labels, and goes on the organization project as `Todo` (`In Progress` once its pull request is open). The pull request is opened ready from `bump/<package>-<version>` and closes the issue. The pull request carries the `dependencies` label. Where GitHub refuses that label, the issue is filed with `afk` alone, the pull request is left unlabeled, and the run log holds a warning; neither is lost.

A second run does nothing in a repository that already has an open pull request for the version, and does not file an issue that is already open. A repository that has the branch but no open pull request is skipped with a warning that names the branch: open a pull request from it, or delete the branch and run the workflow again.

A request that GitHub refuses fails the run and is named in the error. When it refuses an issue in one repository, the job summary marks that repository as failed, the other consumers are still moved, and the `Issues GitHub refused` job then fails the run. A `404` on filing an issue or opening a pull request means the App cannot reach that repository.

## Inputs

| Name | Meaning |
| --- | --- |
| `package` | The Composer package name. Empty reads `uams-web/<repository name>`. |
| `release-tag` | The release tag. Empty reads the tag of the `release` event. |
| `client-id-variable` | The name of the variable that holds the App's Client ID. Default `RELEASE_BUMP_APP_CLIENT_ID`. |
| `app-private-key-secret` | The name of the secret that holds the App's key. Default `RELEASE_BUMP_APP_PRIVATE_KEY`. |
| `issue-only-repositories` | Repositories that get an issue and never a pull request, by name or full name. |
| `dry-run` | `true` prints what would be filed, opened and closed in the job summary, and writes nothing. |
| `project-number` | The organization project the issues are added to. Default `1`. |
| `packagist-wait-minutes` | Minutes to wait for Packagist before the run fails. Default `10`. |
| `pull-request-assignee` | The login assigned to each pull request. Empty assigns nobody. |

## Checking a release before it matters

Run the workflow with `dry-run: true` against a published release. The job summary lists every consumer with its old and new constraint and what would be done. A consumer that has no `composer.lock`, and every consumer of a `patches-*` release, is listed as an issue only, with the reason. The summary also names what would be closed and what would be left open. A consumer listed for a pull request can still end as an issue only: the dry run does not run `composer update`, so it cannot see an update that fails, leaves the package below the release, would move other packages, or may change `patches.lock.json`. A release that is a pre-release produces an empty list.
