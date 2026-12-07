Written against v0.27.0.

`codeql.yml` runs CodeQL on a caller's repository and leaves named paths out of the analysis. CodeQL default setup cannot exclude a path, so a repository with vendored third-party code gets alerts it cannot fix. A repository that needs an exclusion calls this workflow instead of keeping its own copy of the steps.

## Inputs

| Input | Type | Default | Effect |
| --- | --- | --- | --- |
| `languages` | string | `actions,javascript-typescript,python` | Comma-separated CodeQL languages, one analysis job each. The default is the set default setup scans. Blank entries are ignored, and a value with no language fails the run. |
| `paths-ignore` | string | empty | Paths to leave out, one per line, in the form CodeQL's `paths-ignore` takes (for example `assets/lib/pdfjs/**`). Empty leaves nothing out. |

The workflow passes `paths-ignore` to CodeQL as an inline configuration and quotes each line, so the caller carries no configuration file. Analysis runs in `build-mode: none`.

## Steps

1. **Turn off default setup** in the repository's settings (Code security, Code scanning). While it is on, GitHub refuses results uploaded from an advanced workflow. Turning it off is a repository setting, and this workflow does not change it.

2. **Add a caller.** The caller owns the triggers, because the workflow sets none:

   ```yaml
   name: CodeQL
   on:
     pull_request:
     push:
       branches: [main]
     schedule:
       - cron: '30 7 * * 1'
   permissions:
     contents: read
   jobs:
     codeql:
       permissions:
         contents: read
         security-events: write
         actions: read
       uses: UAMS-Web/uams-ci-workflows/.github/workflows/codeql.yml@<tag or commit>
       with:
         paths-ignore: |
           assets/lib/pdfjs/**
   ```

3. **Grant the two permissions in the calling job.** A reusable workflow cannot hold more permission than the job that calls it, so a caller that omits `security-events: write` or `actions: read` fails the analysis.

4. **Leave `paths-ignore` out** to scan every path in the default languages, as default setup does.

**Note:** the called jobs report as `<caller job id> / Analyze (<language>)`. They are not a required check unless the caller's ruleset names them.

## Reference

- [Inputs](Inputs.md): the inputs of `ci.yml`.
- [Project](Project.md): releases and how to report a problem.

<!-- cspell:ignore CodeQL pdfjs -->
