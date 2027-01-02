// Run with `node --test scripts/*.test.mjs`; it needs git and PHP. Covers the `mutate` job's step that collects coverage
// for a changed-files run from the test files that cover the changed files (UAMS-Web/uams-ci-workflows#162). The step's
// own bash is read out of the workflow and run in a scratch repository, with a fixture report in the shape PHPUnit
// writes and a command that records what it was given.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawnSync, execFileSync } from 'node:child_process'
import { mutateJobsText } from './workflow-text.mjs'

const jobs = mutateJobsText()
const mutateJob = jobs.slice(jobs.indexOf('\n  mutate:\n'))
const lines = mutateJob.split('\n')
const stepName = 'Collect coverage for the changed files'

function stepLines(name) {
    const start = lines.findIndex((l) => l === `      - name: ${name}`)
    assert.notEqual(start, -1, `no step named ${name}`)
    let end = start + 1
    while (end < lines.length && !/^ {6}(- |#)/.test(lines[end])) end++
    return lines.slice(start, end)
}

function script() {
    const step = stepLines(stepName)
    const at = step.indexOf('        run: |')
    assert.notEqual(at, -1, 'the step has no run block')
    return step
        .slice(at + 1)
        .map((l) => l.slice(10))
        .join('\n')
}

const put = (dir, files) => {
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true })
        writeFileSync(join(dir, path), text)
    }
}

// A report that returns the array shape PHPUnit writes: lines keyed by file, hits keyed by test index
const report = (coverage, ids) => `<?php
return ['basePath' => '/home/runner/work/app/app/app', 'codeCoverage' => new class {
    public function testIds() { return ${phpList(ids)}; }
    public function lineCoverage() { return [${Object.entries(coverage)
        .map(([file, hits]) => `'${file}' => [${hits.map((tests, i) => `${i + 1} => [${tests.map((t) => `${t} => 1`).join(', ')}]`).join(', ')}]`)
        .join(', ')}]; }
}];
`
function phpList(ids) {
    return `[${ids.map((id) => `'${id.replaceAll('\\', '\\\\')}'`).join(', ')}]`
}

const phpunit = `<?xml version="1.0" encoding="UTF-8"?>
<phpunit bootstrap="vendor/autoload.php">
    <testsuites>
        <testsuite name="Feature"><directory suffix="Test.php">./tests/Feature</directory></testsuite>
        <testsuite name="Unit"><directory>./tests/Unit</directory></testsuite>
    </testsuites>
    <source><include><directory>./app</directory></include></source>
</phpunit>
`

const base = {
    'phpunit.xml': phpunit,
    'app/Alpha.php': '<?php // alpha\n',
    'app/Beta.php': '<?php // beta\n',
    'tests/Feature/AlphaTest.php': '<?php // a\n',
    'tests/Feature/BetaTest.php': '<?php // b\n',
    'tests/Unit/my-area/GammaTest.php': '<?php // g\n',
}
const ids = ['P\\Tests\\Feature\\AlphaTest::__pest_evaluable_it_works', 'P\\Tests\\Feature\\BetaTest::__pest_evaluable_it_works', 'Tests\\Unit\\myarea\\GammaTest::testIt', 'P\\Tests\\Feature\\GoneTest::__pest_evaluable_x']
// Keys are relative to `basePath`, here the repository's `app` folder
const coverage = { 'Alpha.php': [[0], [2]], 'Beta.php': [[1]] }

function run({ uncovered = false, since, matched, change, paths, cached = report(coverage, ids), command = 'bash ../record.sh', used = 0, job = 45, fresh = report({ 'Alpha.php': [[0]], 'Beta.php': [[1]], 'Delta.php': [[0]], 'New.php': [[0]] }, ids) }) {
    const root = mkdtempSync(join(tmpdir(), 'mutate-changed-'))
    try {
        const dir = join(root, 'repo')
        mkdirSync(dir)
        const git = (...a) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: dir, stdio: 'pipe' })
        git('init', '-q', '-b', 'main')
        put(dir, base)
        git('add', '-A')
        git('commit', '-q', '-m', 'base')
        // The commit the base report is said to have been built on, then what the base branch gained after it
        const reportAt = git('rev-parse', 'HEAD').toString().trim()
        if (since) {
            since(dir, git)
            git('add', '-A')
            git('commit', '-q', '-m', 'since')
        }
        change(dir, git)
        git('add', '-A')
        git('commit', '-q', '-m', 'change')
        const temp = join(root, 'temp')
        mkdirSync(temp)
        writeFileSync(join(temp, 'job-start.txt'), `${Math.floor(Date.now() / 1000) - used}\n`)
        if (cached !== null) writeFileSync(join(temp, 'report.php'), cached)
        // Records the arguments and the configuration they name, then writes the report
        writeFileSync(join(root, 'record.sh'), 'printf \'%s\\n\' "$@" > ../args.txt\ncp .mutate-changed-phpunit.xml ../config.xml\ncp ../fresh.php "$MUTATE_COVERAGE_OUT"\n')
        writeFileSync(join(root, 'fresh.php'), fresh)
        writeFileSync(join(temp, 'env'), '')
        writeFileSync(join(temp, 'output'), '')
        writeFileSync(join(temp, 'summary'), '')
        // From a file: Windows argument passing halves the backslashes of a script given with -c
        writeFileSync(join(root, 'step.sh'), script())
        const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '../step.sh'], {
            cwd: dir,
            encoding: 'utf8',
            env: {
                ...process.env,
                COMMAND: command,
                REPORT: join(temp, 'report.php').replaceAll('\\', '/'),
                MATCHED: cached === null ? '' : (matched ?? `mutate-coverage-report-${reportAt}-12`),
                PATHS: paths,
                REPORT_UNCOVERED: String(uncovered),
                SHARD_ID: '0',
                SHARD_OF: '1',
                GITHUB_OUTPUT: join(temp, 'output').replaceAll('\\', '/'),
                GITHUB_STEP_SUMMARY: join(temp, 'summary').replaceAll('\\', '/'),
                JOB_MINUTES: String(job),
                RUNNER_TEMP: temp.replaceAll('\\', '/'),
                GITHUB_ENV: join(temp, 'env').replaceAll('\\', '/'),
            },
        })
        const config = join(root, 'config.xml')
        const xml = existsSync(config) ? readFileSync(config, 'utf8') : null
        // The listed files, relative to the scratch repository
        const listed = (text) => [...text.matchAll(/<file>([^<]*)<\/file>/g)].map((m) => m[1].replaceAll('\\', '/').replace(/^.*\/repo\//, ''))
        return {
            reportAt,
            status: r.status,
            out: r.stdout + r.stderr,
            tests: xml === null ? null : listed(xml),
            xml,
            args: xml === null ? null : readFileSync(join(root, 'args.txt'), 'utf8').trim(),
            left: existsSync(join(dir, '.mutate-changed-phpunit.xml')),
            env: readFileSync(join(temp, 'env'), 'utf8'),
            output: readFileSync(join(temp, 'output'), 'utf8'),
            summary: readFileSync(join(temp, 'summary'), 'utf8'),
        }
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
}

const editAlpha = (dir) => put(dir, { 'app/Alpha.php': '<?php // alpha 2\n' })

test('the tests that ran a changed file are run, and their report is the one loaded', () => {
    const r = run({ change: editAlpha, paths: 'app/Alpha.php' })
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(r.tests, ['tests/Feature/AlphaTest.php', 'tests/Unit/my-area/GammaTest.php'])
    assert.equal(r.args, '--configuration=.mutate-changed-phpunit.xml')
    assert.match(r.xml, /bootstrap="vendor\/autoload\.php"/)
    assert.match(r.xml, /<source>/)
    assert.doesNotMatch(r.xml, /<directory suffix="Test\.php">/)
    assert.equal(r.left, false, 'the generated configuration is removed')
    assert.match(r.out, new RegExp(`built on commit ${r.reportAt}`))
    assert.match(r.env, /^PEST_MUTATE_COVERAGE_REPORT=.*mutate-changed\/report\.php$/m)
    assert.match(r.env, /^PEST_MUTATE_SUITE_SECONDS=120$/m)
})

test('a test file the change adds or edits is run with them', () => {
    const r = run({
        change: (dir) => {
            editAlpha(dir)
            put(dir, { 'tests/Feature/BetaTest.php': '<?php // b 2\n', 'tests/Feature/NewTest.php': '<?php // n\n' })
        },
        paths: 'app/Alpha.php',
    })
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(r.tests, ['tests/Feature/AlphaTest.php', 'tests/Feature/BetaTest.php', 'tests/Feature/NewTest.php', 'tests/Unit/my-area/GammaTest.php'])
})

test('a test file changed since the report was built is run though the report does not name it', () => {
    const r = run({
        since: (dir) => put(dir, { 'tests/Feature/NewTest.php': '<?php // n\n', 'tests/Feature/BetaTest.php': '<?php // b 2\n' }),
        change: editAlpha,
        paths: 'app/Alpha.php',
    })
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(r.tests, ['tests/Feature/AlphaTest.php', 'tests/Feature/BetaTest.php', 'tests/Feature/NewTest.php', 'tests/Unit/my-area/GammaTest.php'])
    assert.match(r.out, /2 test file\(s\) changed since the report was built are run in addition/)
})

test('a file changed since the report that is no test of a suite adds nothing', () => {
    const r = run({
        since: (dir) => put(dir, { 'app/Zeta.php': '<?php // z\n', 'tests/Browser/LoginTest.php': '<?php // l\n' }),
        change: editAlpha,
        paths: 'app/Alpha.php',
    })
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(r.tests, ['tests/Feature/AlphaTest.php', 'tests/Unit/my-area/GammaTest.php'])
    assert.doesNotMatch(r.out, /changed since the report was built/)
})

test('a test the report names that also changed since is run once and not counted as added', () => {
    const r = run({ since: (dir) => put(dir, { 'tests/Feature/AlphaTest.php': '<?php // a 2\n' }), change: editAlpha, paths: 'app/Alpha.php' })
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(r.tests, ['tests/Feature/AlphaTest.php', 'tests/Unit/my-area/GammaTest.php'])
    assert.doesNotMatch(r.out, /changed since the report was built/)
})

test('a test changed since the report that the change deletes is not run', () => {
    const r = run({
        since: (dir) => put(dir, { 'tests/Feature/BetaTest.php': '<?php // b 2\n' }),
        change: (dir, git) => (editAlpha(dir), git('rm', '-q', 'tests/Feature/BetaTest.php')),
        paths: 'app/Alpha.php',
    })
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(r.tests, ['tests/Feature/AlphaTest.php', 'tests/Unit/my-area/GammaTest.php'])
    assert.doesNotMatch(r.xml, /<file><\/file>/)
    assert.doesNotMatch(r.out, /changed since the report was built/)
})

test('a test changed since the report that the change touches too is not counted as added', () => {
    const r = run({
        since: (dir) => put(dir, { 'tests/Feature/BetaTest.php': '<?php // b 2\n' }),
        change: (dir) => (editAlpha(dir), put(dir, { 'tests/Feature/BetaTest.php': '<?php // b 3\n' })),
        paths: 'app/Alpha.php',
    })
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(r.tests, ['tests/Feature/AlphaTest.php', 'tests/Feature/BetaTest.php', 'tests/Unit/my-area/GammaTest.php'])
    assert.doesNotMatch(r.out, /changed since the report was built/)
})

test('a cache entry that names no commit runs the job its own initial suite', () => {
    const r = run({ matched: 'mutate-coverage-report-latest', change: editAlpha, paths: 'app/Alpha.php' })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /does not name the commit the base report was built on, so this run runs its own initial suite/)
    assert.equal(r.tests, null)
})

test('a report commit that is not in the checkout and cannot be fetched runs the job its own initial suite', () => {
    const r = run({ matched: `mutate-coverage-report-${'a'.repeat(40)}-12`, change: editAlpha, paths: 'app/Alpha.php' })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, new RegExp(`${'a'.repeat(40)}\\) is not in this checkout and could not be fetched, so this run runs its own initial suite`))
    assert.equal(r.tests, null)
    const reported = run({ matched: `mutate-coverage-report-${'a'.repeat(40)}-12`, uncovered: true, change: editAlpha, paths: 'app/Alpha.php' })
    assert.equal(reported.status, 0, reported.out)
    assert.equal(reported.output, 'none-left=true\n')
    assert.match(reported.summary, /could not be fetched/)
})

test('a touched test file that no suite holds is left out', () => {
    const r = run({
        change: (dir) => {
            editAlpha(dir)
            put(dir, { 'tests/Browser/LoginTest.php': '<?php // l\n' })
        },
        paths: 'app/Alpha.php',
    })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /LoginTest\.php is in no suite of phpunit\.xml/)
    assert.ok(!r.tests.includes('tests/Browser/LoginTest.php'))
})

test('without a PHPUnit configuration the job runs its own initial suite', () => {
    const r = run({ change: (dir, git) => (editAlpha(dir), git('rm', '-q', 'phpunit.xml')), paths: 'app/Alpha.php' })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /runs its own initial suite/)
    assert.equal(r.tests, null)
})

test('a renamed file is looked up under the name the report holds', () => {
    const r = run({ change: (dir, git) => git('mv', 'app/Beta.php', 'app/Delta.php'), paths: 'app/Delta.php' })
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(r.tests, ['tests/Feature/BetaTest.php'])
})

test('a file the report does not know is named, and the touched tests speak for it', () => {
    const r = run({
        change: (dir) => put(dir, { 'app/New.php': '<?php // new\n', 'tests/Feature/NewTest.php': '<?php // n\n' }),
        paths: 'app/New.php',
    })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /holds no line of app\/New\.php/)
    assert.deepEqual(r.tests, ['tests/Feature/NewTest.php'])
})

test('with no report, one that cannot be read, or no test to run, the job runs its own initial suite and says so', () => {
    for (const [cached, why] of [
        [null, /No coverage report of a full pass/],
        ['<?php return 1;', /could not be read/],
        [report({}, []), /No test file ran a changed file/],
    ]) {
        const r = run({ change: editAlpha, paths: 'app/Alpha.php', cached })
        assert.equal(r.status, 0, r.out)
        assert.match(r.out, why)
        assert.match(r.out, /runs its own initial suite/)
        assert.equal(r.tests, null)
        assert.equal(r.env, '')
    }
})

test('a command that writes no report fails', () => {
    const r = run({ change: editAlpha, paths: 'app/Alpha.php', command: 'true' })
    assert.equal(r.status, 1, r.out)
    assert.match(r.out, /wrote no report/)
})

test('a command that fails on the chosen tests leaves the whole suite to run', () => {
    const r = run({ change: editAlpha, paths: 'app/Alpha.php', command: 'false &&' })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /failed on the chosen tests/)
    assert.equal(r.env, '')
})

test('a default suite named in the configuration is not carried over', () => {
    const r = run({
        change: (dir) => put(dir, { 'phpunit.xml': phpunit.replace('bootstrap=', 'defaultTestSuite="Unit" bootstrap='), 'app/Alpha.php': '<?php // 2\n' }),
        paths: 'app/Alpha.php',
    })
    assert.equal(r.status, 0, r.out)
    assert.doesNotMatch(r.xml, /defaultTestSuite/)
})

test('a changed file the new coverage reaches no line of leaves the whole suite to run', () => {
    for (const fresh of [report({ 'Alpha.php': [[], []] }, ids), report({}, ids)]) {
        const r = run({ change: editAlpha, paths: 'app/Alpha.php', fresh })
        assert.equal(r.status, 0, r.out)
        assert.match(r.out, /reach no line of these changed files/)
        assert.match(r.out, /^ {2}app\/Alpha\.php$/m)
        assert.equal(r.env, '')
    }
    const none = run({ change: editAlpha, paths: 'app/Alpha.php', fresh: report({ 'Alpha.php': [] }, ids) })
    assert.match(none.env, /PEST_MUTATE_COVERAGE_REPORT/, 'a file with no line to reach does not fall back')
})

test('a test class not named by its path is found through Composer', () => {
    const named = ['Acme\\Pkg\\Tests\\Feature\\ClassStyleTest::testIt']
    const r = run({
        change: (dir) =>
            put(dir, {
                'app/Alpha.php': '<?php // 2\n',
                'vendor/autoload.php': "<?php spl_autoload_register(function ($c) { if ($c === 'Acme\\Pkg\\Tests\\Feature\\ClassStyleTest') { require __DIR__.'/../tests/Feature/ClassStyleTest.php'; } });\n",
                'tests/Feature/ClassStyleTest.php': '<?php namespace Acme\\Pkg\\Tests\\Feature; class ClassStyleTest {}\n',
            }),
        paths: 'app/Alpha.php',
        cached: report({ 'Alpha.php': [[0]] }, named),
    })
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(r.tests, ['tests/Feature/ClassStyleTest.php'])
})

test('a test the report names that cannot be found leaves the whole suite to run', () => {
    const r = run({ change: editAlpha, paths: 'app/Alpha.php', cached: report({ 'Alpha.php': [[0, 3]] }, ids) })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /no file in this checkout: Tests\\Feature\\GoneTest/)
    assert.equal(r.tests, null)
    assert.equal(r.env, '')
})

test('a command given as a block scalar keeps its arguments', () => {
    const r = run({ change: editAlpha, paths: 'app/Alpha.php', command: 'bash ../record.sh\n' })
    assert.equal(r.status, 0, r.out)
    assert.equal(r.args, '--configuration=.mutate-changed-phpunit.xml')
})

test('the input is empty by default and gates every step that uses the base report', () => {
    const text = readFileSync(new URL('../.github/workflows/mutate.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
    const input = text.slice(text.indexOf('\n      mutate-changed-coverage-command:\n'))
    assert.match(input.slice(0, 2000), /\n        default: ''\n/)
    for (const name of ['Restore the base branch\'s coverage report', stepName]) {
        assert.ok(stepLines(name).includes("        if: inputs.mutate-changed-coverage-command != '' && steps.select.outputs.mode == 'changed'"), name)
    }
    assert.ok(jobs.includes("        if: steps.gate.outputs.shared == 'true' && inputs.mutate-changed-coverage-command != ''"))
})

test('the step reads the same timeout the job carries', () => {
    const timeout = /^ {4}timeout-minutes: (.+)$/m.exec(mutateJob)?.[1]
    assert.ok(stepLines(stepName).includes(`          JOB_MINUTES: ${timeout}`))
})

const gone = report({ 'Alpha.php': [[0, 3]] }, ids)
const both = (dir) => put(dir, { 'app/Alpha.php': '<?php // 2\n', 'app/Beta.php': '<?php // 2\n' })
// Each case in which the step leaves the whole suite to run, with the input off, and the reason given with it on
const fallbacks = [
    ['no base report', { cached: null }, /No coverage report of a full pass was restored/],
    ['an unreadable base report', { cached: '<?php return 1;' }, /The base report could not be read/],
    ['a test class with no file', { cached: gone }, /names a test class with no file/],
    ['no test for the changed file', { cached: report({}, []) }, /No test file ran a changed file/],
    ['no test left to run in the chosen files', { command: "printf '\\n   \\033[44m INFO \\033[0m No tests found.\\n'; false &&" }, /found no test to run/],
    ['an unreadable new report', { fresh: '<?php return 1;' }, /new coverage report could not be read/],
    ['no PHPUnit configuration', { change: (dir, git) => (editAlpha(dir), git('rm', '-q', 'phpunit.xml')) }, /no phpunit\.xml/],
]

for (const [name, options, why] of fallbacks) {
    test(`with ${name}, the input on leaves the file out and says why, and off runs the whole suite`, () => {
        const on = run({ change: editAlpha, paths: 'app/Alpha.php', ...options, uncovered: true })
        assert.equal(on.status, 0, on.out)
        assert.equal(on.output, 'none-left=true\n')
        assert.equal(on.env, '')
        assert.doesNotMatch(on.out, /runs its own initial suite|so this run runs/)
        assert.match(on.out, why)
        assert.match(on.out, /^::warning title=Changed files not mutated::.*app\/Alpha\.php$/m)
        assert.match(on.summary, why)
        assert.match(on.summary, /^- `app\/Alpha\.php`$/m)

        const off = run({ change: editAlpha, paths: 'app/Alpha.php', ...options })
        assert.equal(off.status, 0, off.out)
        assert.match(off.out, /runs its own initial suite/)
        assert.equal(off.output, '')
        assert.equal(off.summary, '')
    })
}

// Chosen tests that fail, and a command out of time (`timeout` exits 124), with what the error calls each
const broken = [
    ['failing chosen tests', 'printf \'  \\033[41m FAILED \\033[0m  Tests\\\\Feature\\\\AlphaTest > it works   \\n\'; false &&', /failed on the chosen tests, so nothing was mutated: app\/Alpha\.php app\/Beta\.php\. Failing: Tests\\Feature\\AlphaTest > it works$/m],
    ['a command out of time', 'exit 124;', /ran out of time on the chosen tests, so nothing was mutated: app\/Alpha\.php app\/Beta\.php$/m],
]

for (const [name, command, why] of broken) {
    test(`with ${name}, the input on fails the job and says nothing was mutated, and off runs the whole suite`, () => {
        const on = run({ change: both, paths: 'app/Alpha.php,app/Beta.php', command, uncovered: true })
        assert.equal(on.status, 1, on.out)
        assert.match(on.out, /^::error title=Nothing was mutated::/m)
        assert.match(on.out, why)
        assert.equal(on.output, 'none-left=true\n')
        assert.equal(on.env, '')
        assert.match(on.summary, /^### Nothing was mutated/)
        assert.match(on.summary, /^- `app\/Beta\.php`$/m)

        const off = run({ change: both, paths: 'app/Alpha.php,app/Beta.php', command })
        assert.equal(off.status, 0, off.out)
        assert.match(off.out, /runs its own initial suite/)
        assert.equal(off.output, '')
        assert.equal(off.summary, '')
    })
}

test('the command gets a console wide enough not to cut test names short', () => {
    const r = run({ change: editAlpha, paths: 'app/Alpha.php', command: 'echo "columns=$COLUMNS"; bash ../record.sh' })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /^columns=500$/m)
})

test('with the input on, the covered file of two is mutated and the other is reported', () => {
    const options = { change: both, paths: 'app/Alpha.php,app/Beta.php', fresh: report({ 'Alpha.php': [[0]], 'Beta.php': [[]] }, ids) }
    const on = run({ ...options, uncovered: true })
    assert.equal(on.status, 0, on.out)
    assert.equal(on.output, 'paths=app/Alpha.php\n')
    assert.match(on.env, /PEST_MUTATE_COVERAGE_REPORT=/)
    assert.match(on.summary, /^- `app\/Beta\.php`$/m)
    assert.doesNotMatch(on.summary, /Alpha/)

    const off = run(options)
    assert.equal(off.output, '')
    assert.equal(off.env, '')
    assert.match(off.out, /reach no line of these changed files/)
})

test('with the input on and no changed file reached, none is left to mutate', () => {
    const r = run({ change: both, paths: 'app/Alpha.php,app/Beta.php', fresh: report({}, ids), uncovered: true })
    assert.equal(r.status, 0, r.out)
    assert.equal(r.output, 'none-left=true\n')
    assert.equal(r.env, '')
})

test('a command that writes no report still fails with the input on', () => {
    assert.equal(run({ change: editAlpha, paths: 'app/Alpha.php', command: 'true', uncovered: true }).status, 1)
})

test('no step mutates or scores when none is left, and each takes the files that are', () => {
    const at = lines.indexOf('      - name: Check a mutant child can launch')
    const after = lines.slice(at).join('\n')
    const gates = after.match(/^ {8}if: .*steps\.select\.outputs\.mode != 'none'.*$/gm)
    assert.ok(gates.length >= 7, `read ${gates.length} gates`)
    for (const gate of gates) assert.match(gate, /&& steps\.changed\.outputs\.none-left != 'true'$/)
    const paths = after.match(/^ {10}[A-Z_]*PATHS: .*$/gm)
    assert.ok(paths.length >= 4, `read ${paths.length} path lists`)
    for (const line of paths) assert.match(line, /\$\{\{ steps\.changed\.outputs\.paths \|\| steps\.select\.outputs\.paths \}\}$/)
})

test('the report-uncovered input is off by default', () => {
    for (const file of ['mutate.yml', 'ci.yml']) {
        const text = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
        assert.match(text, /\n {6}mutate-changed-report-uncovered:\n {8}description: .*\n {8}type: boolean\n {8}default: false\n/, file)
    }
})

test('with the input on, a command that cannot start or a configuration that is not XML fails the job', () => {
    const missing = { change: editAlpha, paths: 'app/Alpha.php', command: 'no-such-command-here' }
    const on = run({ ...missing, uncovered: true })
    assert.equal(on.status, 1, on.out)
    assert.match(on.out, /could not be run \(exit 127\)/)
    assert.equal(run(missing).status, 0, 'off keeps the fallback')

    const broken = { change: (dir) => put(dir, { 'app/Alpha.php': '<?php // 2\n', 'phpunit.xml': '<phpunit' }), paths: 'app/Alpha.php' }
    const bad = run({ ...broken, uncovered: true })
    assert.equal(bad.status, 1, bad.out)
    assert.match(bad.out, /could not be read as XML/)
    assert.equal(run(broken).status, 0, 'off keeps the fallback')
})
