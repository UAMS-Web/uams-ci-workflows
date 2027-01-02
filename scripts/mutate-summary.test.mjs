// Run with `node --test scripts/*.test.mjs`. Runs the `Summarize the mutants that did not die` step that
// `.github/workflows/ci.yml` carries in the `mutate` job (UAMS-Web/uams-ci-workflows#89), extracted from the workflow and
// executed under `bash -eo pipefail` over a `mutate.log` fixture, and reads the job summary it writes. The fixtures follow
// what Pest prints, measured with pestphp/pest v5.3.7 and pestphp/pest-plugin-mutate v5.0.2: a `RUN <path>` heading per
// file, `- Line N: Mutator` per uncovered mutant, `t Line N: Mutator` per timed-out one, and a closing block per untested
// or uncovered mutant, `UNTESTED|UNCOVERED <path>  > Line N: Mutator - ID: <id>`, then the diff.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { chainText } from './workflow-text.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const ciText = chainText().replace(/\r\n/g, '\n')

const STEP = /^ {6}- name: Summarize the mutants that did not die\n(?: {8}.*\n)*? {8}run: \|\n((?: {10}.*\n| *\n)+)/m
const stepMatch = ciText.match(STEP)
const script = stepMatch ? stepMatch[1].replace(/^ {10}/gm, '') : null

const WS = '/home/runner/work/plugin/plugin'
const ESC = '\u001b'
const bold = (text) => `${ESC}[1m${text}${ESC}[0m`

// Runs the step over `log` and returns the summary it appended.
function summarize(log, { id = 0, of = 1, workspace = WS, paths = '' } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'mutate-summary-'))
    try {
        writeFileSync(join(dir, 'mutate.log'), log)
        writeFileSync(join(dir, 'step.sh'), script)
        writeFileSync(join(dir, 'summary.md'), '')
        const r = spawnSync('bash', ['-eo', 'pipefail', 'step.sh'], {
            cwd: dir,
            env: { ...process.env, GITHUB_STEP_SUMMARY: join(dir, 'summary.md').replace(/\\/g, '/'), SHARD_ID: String(id), SHARD_OF: String(of), WORKSPACE: workspace, SELECTED_PATHS: paths },
            encoding: 'utf8',
        })
        if (r.error) throw r.error
        return { status: r.status, stderr: r.stderr, summary: readFileSync(join(dir, 'summary.md'), 'utf8') }
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}

const block = (kind, file, line, mutator, hex) =>
    `  ${'-'.repeat(100)}\n   ${bold(kind)}  ${WS}/${file}  > Line ${line}: ${mutator} - ID: ${hex}\n  - $a = 1;\n  + $a = 2;\n`

// Two files with findings and one clean file, as the non-compact printer prints a run.
const WITH_FINDINGS =
    `  Mutating application files...\n  12 Mutations for 3 Files created\n` +
    `   RUN  ${WS}/inc/a.php\n  ✓ Line 5: IfNegated\n  - Line 9: PlusToMinus\n  - Line 9: IncrementInteger\n  ⨯ Line 12: TernaryNegated\n` +
    `   RUN  ${WS}/inc/b.php\n  ✓ Line 3: IfNegated\n  t Line 4: RemoveMethodCall\n  - Line 8: IfNegated\n` +
    `   RUN  ${WS}/inc/clean.php\n  ✓ Line 2: IfNegated\n` +
    block('UNCOVERED', 'inc/a.php', 9, 'PlusToMinus', '16293dfafaab3e28') +
    block('UNCOVERED', 'inc/a.php', 9, 'IncrementInteger', 'd41c4f76ad3c96f2') +
    block('UNTESTED', 'inc/a.php', 12, 'TernaryNegated', '88384975dd33397c') +
    block('UNCOVERED', 'inc/b.php', 8, 'IfNegated', '357fc2bebbcf011a') +
    `  Mutations: 1 untested, 3 uncovered, 1 timeout, 7 tested\n  Score:     58.33%\n  Duration:  12.34s\n`

test('the workflow carries the summary step once, in the mutate job', () => {
    assert.ok(script !== null, 'the `Summarize the mutants that did not die` step is in the workflow')
    assert.equal(ciText.split('- name: Summarize the mutants that did not die').length - 1, 1)
})

test('a log with per-mutant lines gives one row per file, with the counts of each kind and a total', () => {
    const r = summarize(WITH_FINDINGS, { id: 1, of: 4 })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.summary, /### Mutants that did not die \(leg 2 of 4\)/)
    assert.match(r.summary, /^\| `inc\/a\.php` \| 1 \| 2 \| 0 \|$/m)
    assert.match(r.summary, /^\| `inc\/b\.php` \| 0 \| 1 \| 1 \|$/m)
    assert.match(r.summary, /^\| \*\*Total\*\* \| \*\*1\*\* \| \*\*3\*\* \| \*\*1\*\* \|$/m)
    assert.doesNotMatch(r.summary.split('### Mutants per file')[0], /clean\.php/)
    assert.match(r.summary, /`mutate-log-2` artifact/)
})

test('the rows are ordered by the number of mutants that did not die, most first', () => {
    const r = summarize(WITH_FINDINGS)
    assert.ok(r.summary.indexOf('inc/a.php') < r.summary.indexOf('inc/b.php'), r.summary)
})

test('the colors Pest writes and the carriage returns of a Windows log do not change the rows', () => {
    const r = summarize(WITH_FINDINGS.replace(/\n/g, '\r\n'))
    assert.match(r.summary, /^\| `inc\/a\.php` \| 1 \| 2 \| 0 \|$/m)
})

test('a log with only totals gives no rows and says so', () => {
    const r = summarize(`  12 Mutations for 3 Files created\n  Mutations: 1 untested, 3 uncovered, 8 tested\n  Score:     66.67%\n`)
    assert.equal(r.status, 0, r.stderr)
    assert.doesNotMatch(r.summary, /^\| /m)
    assert.match(r.summary, /No untested, uncovered or timed-out mutant is listed/)
})

test('a run with no mutant that did not die shows no rows', () => {
    const r = summarize(`  3 Mutations for 1 Files created\n   RUN  ${WS}/inc/a.php\n  ✓ Line 5: IfNegated\n  ✓ Line 6: IfNegated\n  ✓ Line 7: IfNegated\n  Mutations: 3 tested\n  Score:     100.00%\n`)
    assert.equal(r.status, 0, r.stderr)
    const survivors = r.summary.split('### Mutants per file')[0]
    assert.doesNotMatch(survivors, /^\| /m)
    assert.match(survivors, /No untested, uncovered or timed-out mutant is listed/)
})

test('an empty log still gives a summary and does not fail the step', () => {
    const r = summarize('')
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.summary, /No untested, uncovered or timed-out mutant is listed/)
})

test('a timed-out mutant that the log cannot place in a file is counted in a note', () => {
    const compact = `  5 Mutations for 1 Files created\n  ${'.'.repeat(3)}t.\n` + block('UNCOVERED', 'inc/a.php', 9, 'PlusToMinus', '16293dfafaab3e28') + `  Mutations: 1 uncovered, 1 timeout, 3 tested\n`
    const r = summarize(compact)
    assert.match(r.summary, /^\| `inc\/a\.php` \| 0 \| 1 \| 0 \|$/m)
    assert.match(r.summary, /1 timed-out mutant\(s\) in the totals have no file in the log/)
})

test('a path outside the workspace prefix keeps its own form, and a path with spaces is read whole', () => {
    const log = `  1 Mutations for 1 Files created\n   UNCOVERED  /elsewhere/my dir/x.php  > Line 3: IfNegated - ID: abc\n  Mutations: 1 uncovered\n`
    const r = summarize(log)
    assert.match(r.summary, /^\| `\/elsewhere\/my dir\/x\.php` \| 0 \| 1 \| 0 \|$/m)
})

test('a leg that wrote no log does not fail the step', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mutate-summary-'))
    try {
        writeFileSync(join(dir, 'step.sh'), script)
        writeFileSync(join(dir, 'summary.md'), '')
        const r = spawnSync('bash', ['-eo', 'pipefail', 'step.sh'], {
            cwd: dir,
            env: { ...process.env, GITHUB_STEP_SUMMARY: join(dir, 'summary.md').replace(/\\/g, '/'), SHARD_ID: '0', SHARD_OF: '1', WORKSPACE: WS },
            encoding: 'utf8',
        })
        assert.equal(r.status, 0, r.stderr)
        assert.match(r.stdout, /wrote no mutate\.log/)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test('every mutate leg uploads its log, passing or failing, under a name carrying its number', () => {
    const m = ciText.match(/^ {6}- name: Keep the mutation log\n((?: {8}.*\n| {10}.*\n)+)/m)
    assert.ok(m, 'the `Keep the mutation log` step is in the workflow')
    assert.match(m[1], /^ {8}if: always\(\) && steps\.select\.outputs\.mode != 'none' && steps\.changed\.outputs\.none-left != 'true'$/m)
    assert.match(m[1], /^ {8}uses: actions\/upload-artifact@v7$/m)
    assert.match(m[1], /^ {10}name: mutate-log-\$\{\{ matrix\.shard\.n \}\}$/m)
    assert.match(m[1], /^ {10}path: mutate\.log$/m)
})

// UAMS-Web/uams-ci-workflows#96: one row per mutated file, with its total, the counts of each kind and its score.
const perFile = (summary) => summary.split('### Mutants per file')[1] ?? ''

test('every file the leg mutated has a row, a file with no survivor too, with its counts and score', () => {
    const r = summarize(WITH_FINDINGS)
    const t = perFile(r.summary)
    assert.match(t, /^\| `inc\/a\.php` \| 4 \| 1 \| 1 \| 2 \| 0 \| 25\.00% \|$/m)
    assert.match(t, /^\| `inc\/b\.php` \| 3 \| 1 \| 0 \| 1 \| 1 \| 33\.33% \|$/m)
    assert.match(t, /^\| `inc\/clean\.php` \| 1 \| 1 \| 0 \| 0 \| 0 \| 100\.00% \|$/m)
    assert.match(t, /^\| \*\*Total\*\* \| \*\*8\*\* \| \*\*3\*\* \| \*\*1\*\* \| \*\*3\*\* \| \*\*1\*\* \| \*\*37\.50%\*\* \|$/m)
    assert.doesNotMatch(t, /Not measured/)
})

test('the diff lines of the closing summary are not counted as mutants', () => {
    const t = perFile(summarize(WITH_FINDINGS).summary)
    assert.match(t, /`inc\/a\.php` \| 4 \|/)
})

test('a selected file with no mutants in the log is listed as not measured, and a measured one is not', () => {
    const r = summarize(WITH_FINDINGS, { paths: 'inc/a.php,inc/never.php' })
    const t = perFile(r.summary)
    assert.match(t, /Not measured/)
    assert.match(t, /^- `inc\/never\.php`$/m)
    assert.doesNotMatch(t, /^- `inc\/a\.php`$/m)
})

test('a changed-files run is read the same way, from its own selected paths', () => {
    const r = summarize(WITH_FINDINGS, { paths: 'inc/clean.php,inc/b.php,inc/a.php' })
    assert.doesNotMatch(perFile(r.summary), /Not measured/)
})

test('a compact log says the per-file totals are not available and prints no per-file rows', () => {
    const compact = `  5 Mutations for 1 Files created
  ${'.'.repeat(3)}t.
` + block('UNCOVERED', 'inc/a.php', 9, 'PlusToMinus', '16293dfafaab3e28') + `  Mutations: 1 uncovered, 1 timeout, 3 tested
`
    const t = perFile(summarize(compact, { paths: 'inc/a.php' }).summary)
    assert.match(t, /Per-file totals are not available/)
    assert.doesNotMatch(t, /^\| /m)
    assert.doesNotMatch(t, /Not measured/)
})

test('a Windows log with colors gives the same per-file rows', () => {
    const r = summarize(WITH_FINDINGS.replace(/\n/g, '\r\n').replace(/✓/g, bold('✓')))
    assert.match(perFile(r.summary), /^\| `inc\/a\.php` \| 4 \| 1 \| 1 \| 2 \| 0 \| 25\.00% \|$/m)
})

test('a line in a closing diff that looks like a mutant line is not counted', () => {
    const log = `  2 Mutations for 1 Files created\n   RUN  ${WS}/inc/a.php\n  ✓ Line 5: IfNegated\n  ⨯ Line 6: IfNegated\n` +
        `  ${'-'.repeat(100)}\n   UNTESTED  ${WS}/inc/a.php  > Line 6: IfNegated - ID: abc\n  - Line 7: IfNegated\n  + Line 8: IfNegated\n  Mutations: 1 untested, 1 tested\n`
    assert.match(perFile(summarize(log).summary), /^\| `inc\/a\.php` \| 2 \| 1 \| 1 \| 0 \| 0 \| 50\.00% \|$/m)
})

// patches-pest-plugin-mutate v1.8.0 prints a closing block per timed-out mutant (UAMS-Web/uams-ci-workflows#311).
test('a compact log places each timed-out mutant by its TIMEOUT block and leaves no note', () => {
    const r = summarize(`  5 Mutations for 2 Files created\n  ..tt.\n` + block('TIMEOUT', 'inc/a.php', 9, 'PlusToMinus', '16293dfafaab3e28') + block('TIMEOUT', 'inc/b.php', 4, 'RemoveMethodCall', 'd41c4f76ad3c96f2') + `  Mutations: 2 timeout, 3 tested\n`)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.summary, /^\| `inc\/a\.php` \| 0 \| 0 \| 1 \|$/m)
    assert.match(r.summary, /^\| `inc\/b\.php` \| 0 \| 0 \| 1 \|$/m)
    assert.match(r.summary, /^\| \*\*Total\*\* \| \*\*0\*\* \| \*\*0\*\* \| \*\*2\*\* \|$/m)
    assert.doesNotMatch(r.summary, /have no file in the log/)
})

test('a timed-out mutant with both a line and a TIMEOUT block is counted once', () => {
    const log = WITH_FINDINGS.replace(`  Mutations: 1 untested`, block('TIMEOUT', 'inc/b.php', 4, 'RemoveMethodCall', '0123456789abcdef') + `  Mutations: 1 untested`)
    const r = summarize(log)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.summary, /^\| `inc\/b\.php` \| 0 \| 1 \| 1 \|$/m)
    assert.match(r.summary, /^\| \*\*Total\*\* \| \*\*1\*\* \| \*\*3\*\* \| \*\*1\*\* \|$/m)
    assert.equal(r.summary.split('### Mutants per file')[1], summarize(WITH_FINDINGS).summary.split('### Mutants per file')[1])
})
