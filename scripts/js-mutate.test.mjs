// Run with `node --test scripts/*.test.mjs`. Covers `.github/actions/js-mutate/js-mutate.mjs`, the planning and report
// check of the optional JavaScript mutation job (UAMS-Web/uams-ci-workflows#216). No Stryker, no git, no network: the
// repository and the report are stand-ins.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    checkReport, isMutable, main, parsePaths, plan, runKind, selectFiles, underPaths,
} from '../.github/actions/js-mutate/js-mutate.mjs'

const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)

const repo = ({ tracked = [], changed = [], hasBase = true } = {}) => ({
    tracked: () => tracked,
    changed: () => changed,
    hasCommit: () => hasBase,
})
const configured = { exists: (name) => name === 'stryker.config.json' }

const mutant = (status, line, extra = {}) => ({
    id: `${status}-${line}`,
    mutatorName: 'StringLiteral',
    replacement: '""',
    status,
    location: { start: { line, column: 1 }, end: { line, column: 5 } },
    ...extra,
})
const report = (...mutants) => ({ schemaVersion: '1.0', files: { 'src/a.mjs': { language: 'javascript', source: '', mutants } } })

// ---------------------------------------------------------------- paths and file selection

test('paths are cleaned into repository-relative prefixes', () => {
    assert.deepEqual(parsePaths('src  ./lib/ \n assets/js'), ['src', 'lib', 'assets/js'])
    assert.deepEqual(parsePaths('src\\app'), ['src/app'])
})

test('a path that is empty, absolute, parent-relative, a pattern or a comma list is refused', () => {
    assert.throws(() => parsePaths(''), /names no path/)
    assert.throws(() => parsePaths('   '), /names no path/)
    assert.throws(() => parsePaths('/etc'), /not a repository-relative path/)
    assert.throws(() => parsePaths('C:/x'), /not a repository-relative path/)
    assert.throws(() => parsePaths('../x'), /not a repository-relative path/)
    assert.throws(() => parsePaths('src/**'), /glob or comma/)
    assert.throws(() => parsePaths('src,lib'), /glob or comma/)
})

test('only first-party JavaScript source is mutable', () => {
    for (const file of ['src/a.js', 'src/a.mjs', 'src/a.cjs', 'src/a.jsx', 'src/deep/a.mjs']) assert.equal(isMutable(file), true, file)
    for (const file of [
        'src/a.test.mjs', 'src/a.spec.js', 'src/__tests__/a.js', 'src/a.min.js', 'src/a.ts', 'src/a.d.ts', 'src/readme.md',
        'node_modules/x/index.js', 'src/node_modules/x.js', 'src/vendor/x.js',
    ]) assert.equal(isMutable(file), false, file)
})

test('a path matches a file only on a directory boundary', () => {
    assert.equal(underPaths('src/a.mjs', ['src']), true)
    assert.equal(underPaths('src', ['src']), true)
    assert.equal(underPaths('srcs/a.mjs', ['src']), false)
    assert.equal(underPaths('lib/src/a.mjs', ['src']), false)
})

test('selection keeps the sorted, de-duplicated JavaScript under the paths', () => {
    assert.deepEqual(
        selectFiles(['src/b.mjs', 'src/a.mjs', 'src/a.mjs', 'src/a.test.mjs', 'docs/x.mjs', 'src/x.md'], ['src']),
        ['src/a.mjs', 'src/b.mjs'],
    )
})

// ---------------------------------------------------------------- the event decides the run

test('a pull request and a push mutate what changed; any other event, or a push with no parent, mutates everything', () => {
    assert.equal(runKind('pull_request', BASE), 'changed')
    assert.equal(runKind('pull_request_target', BASE), 'changed')
    assert.equal(runKind('push', BASE), 'changed')
    assert.equal(runKind('push', '0'.repeat(40)), 'full')
    assert.equal(runKind('push', ''), 'full')
    assert.equal(runKind('schedule', BASE), 'full')
    assert.equal(runKind('workflow_dispatch', BASE), 'full')
})

// ---------------------------------------------------------------- planning

test('a pull request plans only the changed JavaScript under the named paths', () => {
    const result = plan(
        { EVENT_NAME: 'pull_request', BASE_SHA: BASE, HEAD_SHA: HEAD, PATHS: 'src' },
        { ...configured, git: repo({ changed: ['src/b.mjs', 'src/a.test.mjs', 'docs/guide.mjs', 'README.md'], tracked: ['src/a.mjs', 'src/b.mjs', 'src/c.mjs'] }) },
    )
    assert.equal(result.kind, 'changed')
    assert.deepEqual(result.files, ['src/b.mjs'])
    assert.equal(result.run, true)
})

test('a scheduled or dispatched run plans every tracked file under every named path', () => {
    for (const eventName of ['schedule', 'workflow_dispatch']) {
        const result = plan(
            { EVENT_NAME: eventName, BASE_SHA: BASE, PATHS: 'src lib' },
            { ...configured, git: repo({ changed: ['src/only-changed.mjs'], tracked: ['src/a.mjs', 'lib/b.js', 'tests/c.mjs', 'src/a.test.mjs'] }) },
        )
        assert.equal(result.kind, 'full', eventName)
        assert.deepEqual(result.files, ['lib/b.js', 'src/a.mjs'], eventName)
    }
})

test('a pull request that changes no JavaScript source passes with nothing to mutate', () => {
    const result = plan(
        { EVENT_NAME: 'pull_request', BASE_SHA: BASE, HEAD_SHA: HEAD, PATHS: 'src' },
        { ...configured, git: repo({ changed: ['README.md', 'src/a.test.mjs'], tracked: ['src/a.mjs'] }) },
    )
    assert.equal(result.run, false)
    assert.deepEqual(result.files, [])
    assert.match(result.notes.join(' '), /nothing is mutated/)
})

test('a run fails on a path that matches no tracked JavaScript source file, and names that path only', () => {
    const changed = { EVENT_NAME: 'pull_request', BASE_SHA: BASE, HEAD_SHA: HEAD }
    const git = repo({ changed: ['README.md'], tracked: ['src/a.mjs', 'lib/a.test.mjs', 'README.md'] })
    assert.throws(() => plan({ ...changed, PATHS: 'scr' }, { ...configured, git }), /no tracked JavaScript file under scr;/)
    assert.throws(() => plan({ ...changed, PATHS: 'src lib' }, { ...configured, git }), /no tracked JavaScript file under lib;/)
    assert.equal(plan({ ...changed, PATHS: 'src' }, { ...configured, git }).run, false)
    // A path that does select a file does not hide the one beside it that selects none.
    const edited = repo({ changed: ['src/a.mjs'], tracked: ['src/a.mjs'] })
    assert.throws(() => plan({ ...changed, PATHS: 'src scr' }, { ...configured, git: edited }), /no tracked JavaScript file under scr;/)
    assert.throws(() => plan({ EVENT_NAME: 'schedule', PATHS: 'src scr' }, { ...configured, git: edited }), /no tracked JavaScript file under scr;/)
    assert.deepEqual(plan({ ...changed, PATHS: 'src' }, { ...configured, git: edited }).files, ['src/a.mjs'])
})

test('a full run with no JavaScript file under the named paths is a setup error', () => {
    assert.throws(
        () => plan({ EVENT_NAME: 'schedule', PATHS: 'src' }, { ...configured, git: repo({ tracked: ['README.md', 'lib/a.mjs', 'src/a.test.mjs'] }) }),
        /no tracked JavaScript file under src/,
    )
})

test('a base commit missing from the checkout falls back to a full run and says so', () => {
    const result = plan(
        { EVENT_NAME: 'pull_request', BASE_SHA: BASE, PATHS: 'src' },
        { ...configured, git: repo({ hasBase: false, tracked: ['src/a.mjs'], changed: [] }) },
    )
    assert.equal(result.kind, 'full')
    assert.deepEqual(result.files, ['src/a.mjs'])
    assert.match(result.notes.join(' '), /not in the checkout/)
})

test('a repository without a Stryker configuration is a setup error that names the files looked for', () => {
    assert.throws(
        () => plan({ EVENT_NAME: 'schedule', PATHS: 'src' }, { exists: () => false, git: repo({ tracked: ['src/a.mjs'] }) }),
        /no Stryker configuration.*stryker\.config\.json/,
    )
})

test('a file name with a comma is refused, since the mutate list is comma separated', () => {
    assert.throws(
        () => plan({ EVENT_NAME: 'schedule', PATHS: 'src' }, { ...configured, git: repo({ tracked: ['src/a,b.mjs'] }) }),
        /comma in its name/,
    )
})

// ---------------------------------------------------------------- the report

test('a report with every mutant killed or timed out passes with a full score', () => {
    const result = checkReport(report(mutant('Killed', 1), mutant('Timeout', 2), mutant('Killed', 3)))
    assert.deepEqual(result.failures, [])
    assert.equal(result.score, 100)
    assert.equal(result.total, 3)
})

test('a survivor and an uncovered mutant each fail, naming the file, line and mutator', () => {
    const result = checkReport(report(mutant('Killed', 1), mutant('Survived', 7), mutant('NoCoverage', 9)))
    assert.equal(result.failures.length, 2)
    assert.match(result.failures[0], /^src\/a\.mjs:7 Survived StringLiteral/)
    assert.match(result.failures[1], /^src\/a\.mjs:9 NoCoverage StringLiteral/)
    assert.match(result.failures[0], /Stryker disable next-line StringLiteral/)
    assert.equal(Math.round(result.score), 33)
})

test('an unfinished mutant fails the run', () => {
    assert.equal(checkReport(report(mutant('Pending', 4))).failures.length, 1)
})

test('an ignored mutant with a reason passes and one without a reason fails', () => {
    assert.deepEqual(checkReport(report(mutant('Killed', 1), mutant('Ignored', 2, { statusReason: 'the default is a display string' }))).failures, [])
    // StrykerJS 10.2.0 records this text for an annotation with no reason, or with a colon and nothing after it.
    const bare = checkReport(report(mutant('Ignored', 2), mutant('Ignored', 3, { statusReason: '   ' }), mutant('Ignored', 4, { statusReason: 'Ignored using a comment' })))
    assert.equal(bare.failures.length, 3)
    assert.match(bare.failures[0], /ignored StringLiteral with no reason/)
})

test('a line whose annotation ignores more mutants than the limit fails', () => {
    const many = Array.from({ length: 6 }, (_, index) => mutant('Ignored', 5, { id: `i${index}`, statusReason: 'reason' }))
    const result = checkReport(report(...many))
    assert.equal(result.failures.length, 1)
    assert.match(result.failures[0], /src\/a\.mjs:5 ignores 6 mutants, over the limit of 5/)
    assert.deepEqual(checkReport(report(...many), { breadthLimit: 6 }).failures, [])
})

test('a report whose mutants all ended in an error fails, and one that also measured or ignored a mutant does not', () => {
    const broken = checkReport(report(mutant('RuntimeError', 1), mutant('CompileError', 2)))
    assert.equal(broken.failures.length, 1)
    assert.match(broken.failures[0], /every one of the 2 mutants ended in a runtime or compile error/)
    assert.equal(broken.invalid, 2)
    assert.deepEqual(checkReport(report(mutant('RuntimeError', 1), mutant('Killed', 2))).failures, [])
    assert.deepEqual(checkReport(report(mutant('RuntimeError', 1), mutant('Ignored', 2, { statusReason: 'r' }))).failures, [])
    assert.deepEqual(checkReport(report(mutant('Ignored', 2, { statusReason: 'r' }))).failures, [])
    assert.deepEqual(checkReport(report()).failures, [])
})

test('ignored mutants stay out of the score', () => {
    assert.equal(checkReport(report(mutant('Killed', 1), mutant('Ignored', 2, { statusReason: 'r' }))).score, 100)
})

// ---------------------------------------------------------------- the entry point

const run = (mode, env, deps) => {
    const lines = []
    const code = main(mode, env, { ...deps, log: (line) => lines.push(line) })
    return { code, lines }
}

test('check: a planted survivor fails the job, and annotating it with a reason makes the job pass', () => {
    const planted = report(mutant('Killed', 1), mutant('Survived', 8))
    const failing = run('check', { REPORT: 'r.json', KIND: 'changed', COUNT: '1' }, { readFile: () => JSON.stringify(planted) })
    assert.equal(failing.code, 1)
    assert.ok(failing.lines.some((line) => line.startsWith('::error::src/a.mjs:8 Survived')))

    const annotated = report(mutant('Killed', 1), mutant('Ignored', 8, { statusReason: 'a display default no behavior reads' }))
    const passing = run('check', { REPORT: 'r.json', KIND: 'changed', COUNT: '1' }, { readFile: () => JSON.stringify(annotated) })
    assert.equal(passing.code, 0)
})

test('check: the report is read from the default path StrykerJS writes when none is given', () => {
    const paths = []
    const result = run('check', {}, { readFile: (path) => { paths.push(path); return JSON.stringify(report(mutant('Killed', 1))) } })
    assert.equal(result.code, 0)
    assert.deepEqual(paths, ['reports/mutation/mutation.json'])
})

test('check: a missing or unreadable report fails', () => {
    const result = run('check', { REPORT: 'r.json' }, { readFile: () => { throw new Error('ENOENT') } })
    assert.equal(result.code, 1)
    assert.match(result.lines.join('\n'), /could not read the Stryker report at r\.json/)
})

test('check: no mutants fails a full run and passes a changed-files run', () => {
    const empty = JSON.stringify(report())
    assert.equal(run('check', { REPORT: 'r.json', KIND: 'full' }, { readFile: () => empty }).code, 1)
    assert.equal(run('check', { REPORT: 'r.json', KIND: 'changed' }, { readFile: () => empty }).code, 0)
})

test('check: a breadth limit that is not a count fails', () => {
    assert.equal(run('check', { REPORT: 'r.json', BREADTH_LIMIT: 'many' }, { readFile: () => JSON.stringify(report(mutant('Killed', 1))) }).code, 1)
})

test('plan: reports its outputs and fails on a setup error', () => {
    const ok = run('plan', { EVENT_NAME: 'schedule', PATHS: 'src' }, { ...configured, git: repo({ tracked: ['src/a.mjs'] }) })
    assert.equal(ok.code, 0)
    assert.match(ok.lines.join('\n'), /All JavaScript files to mutate \(1\)/)
    const bad = run('plan', { EVENT_NAME: 'schedule', PATHS: 'src' }, { ...configured, git: repo({ tracked: [] }) })
    assert.equal(bad.code, 1)
})

test('an unknown mode fails', () => {
    assert.equal(run('mutate', {}, {}).code, 1)
})

// ---------------------------------------------------------------- the job in ci.yml

const ci = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n')
const jobText = ci.slice(ci.indexOf('\n  js-mutation:\n'), ci.indexOf('\n  mutation-smoke:\n'))

test('ci.yml carries the three inputs, off or defaulted so a caller that sets none is unchanged', () => {
    assert.match(ci, /\n {6}js-mutation:\n {8}description: [^\n]+\n {8}type: boolean\n {8}default: false\n/)
    assert.match(ci, /\n {6}js-mutation-paths:\n {8}description: [^\n]+\n {8}type: string\n {8}default: src\n/)
    assert.match(ci, /\n {6}js-mutation-timeout-minutes:\n {8}description: [^\n]+\n {8}type: number\n {8}default: 45\n/)
})

test('ci.yml runs the job only on the input, after pint, on Linux unless a caller names it', () => {
    assert.ok(jobText.length > 100, 'the js-mutation job was not found')
    assert.match(jobText, /if: \$\{\{ !cancelled\(\) && inputs\.js-mutation && \(needs\.pint\.result == 'success' \|\| !inputs\.php-checks\) \}\}/)
    assert.match(jobText, /needs: \[pint\]/)
    assert.match(jobText, /\|\| '\["ubuntu-latest"\]'\) \}\}/)
})

test('ci.yml plans, mutates only the planned files and checks, through the action of this repository', () => {
    assert.equal(jobText.match(/uses: \$\/\.github\/actions\/js-mutate/g)?.length, 2)
    assert.match(jobText, /mode: plan/)
    assert.match(jobText, /mode: check/)
    assert.match(jobText, /npx stryker run --mutate "\$FILES" --reporters json,clear-text/)
    assert.doesNotMatch(jobText, /jsonReporter/)
    assert.match(jobText, /fetch-depth: 0/)
})

test('ci.yml has the job in the result gate and its skipped-by-design list', () => {
    assert.match(ci, /needs: \[[^\]]*compatibility-highest, js-mutation[,\]]/)
    assert.ok(ci.includes("!inputs.js-mutation && 'js-mutation ' || ''"))
})

test('the action file passes its inputs by environment, never into the script text', () => {
    const action = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'actions', 'js-mutate', 'action.yml'), 'utf8')
    assert.match(action, /run: node "\$GITHUB_ACTION_PATH\/js-mutate\.mjs" "\$MODE"/)
    assert.doesNotMatch(action, /run:[^\n]*\$\{\{/)
})
