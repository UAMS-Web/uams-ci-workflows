`host-tests.yml` runs a `uams-web/*` package's host-app tests for a pull request. The package's `tests/Feature` files run only inside [`UAMS-Web/uams-statamic`](https://github.com/UAMS-Web/uams-statamic), so the job starts that repository's **Package host tests** workflow on its `main` for the pull request's head commit, waits for it, passes or fails with it, and links the run in the job summary.

It is in releases after v0.30.1.

## Before adding the caller

A GitHub App must be installed on `UAMS-Web/uams-statamic` alone, with the **Actions** repository permission set to **Read and write**. Store its ID as a variable and its private key as a secret in the package repository.

**Anyone who can push a branch to the package repository can use that credential** to start, cancel or re-run any workflow on `UAMS-Web/uams-statamic`, because the permission is not limited to one workflow.

A Dependabot pull request reads the Dependabot secrets rather than the Actions secrets, so store the key in both. Without it the job fails on such a pull request.

## The caller

```yaml
name: Host-app tests

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

jobs:
  host-tests:
    uses: UAMS-Web/uams-ci-workflows/.github/workflows/host-tests.yml@<tag>
    permissions:
      contents: read
      pull-requests: read
    with:
      app-id: ${{ vars.HOST_TESTS_APP_ID }}
    secrets:
      app-private-key: ${{ secrets.HOST_TESTS_APP_PRIVATE_KEY }}
```

The `ready_for_review` type is what starts a run when a draft is marked ready.

## Inputs

| Name | Kind | Meaning |
| --- | --- | --- |
| `app-id` | input | The GitHub App's ID. The job fails, naming it, when a run is due and it is empty. |
| `app-private-key` | secret | The App's private key. The same applies. |

The package is read from the `name` in `composer.json` at the head commit, which must be `uams-web/*`.

## When no run starts

The job passes, and its summary says why, when:

- the branch is in a fork;
- the pull request is a draft;
- every changed file is under `docs/`, `.claude/`, `.agents/`, `.cursor/` or `.vscode/`, or is a Markdown file. A file renamed out of another place counts as changed there too;
- the event is not `pull_request`.

The whole job is skipped while the repository variable `RUN_REMOTE_CI` is `false`.

## A newer push

A newer push to the same pull request cancels the waiting job, and the job cancels the run it started on `UAMS-Web/uams-statamic`.

## Dependency changes

The run tests the package's code inside the site's installed dependencies. When the pull request changes `require` or `require-dev` in `composer.json`, the summary says that the site's installed versions were used.

## Cost

The job holds a runner while it waits, for as long as the site's run takes.
