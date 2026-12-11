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

function run({ change, paths, cached = report(coverage, ids), command = 'bash ../record.sh', used = 0, job = 45, fresh = report({ 'Alpha.php': [[0]], 'Beta.php': [[1]], 'Delta.php': [[0]], 'New.php': [[0]] }, ids) }) {
    const root = mkdtempSync(join(tmpdir(), 'mutate-changed-'))
    try {
        const dir = join(root, 'repo')
        mkdirSync(dir)
        const git = (...a) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: dir, stdio: 'pipe' })
        git('init', '-q', '-b', 'main')
        put(dir, base)
        git('add', '-A')
        git('commit', '-q', '-m', 'base')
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
        // From a file: Windows argument passing halves the backslashes of a script given with -c
        writeFileSync(join(root, 'step.sh'), script())
        const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '../step.sh'], {
            cwd: dir,
            encoding: 'utf8',
            env: {
                ...process.env,
                COMMAND: command,
                REPORT: join(temp, 'report.php').replaceAll('\\', '/'),
                MATCHED: cached === null ? '' : `mutate-coverage-report-${'a'.repeat(40)}-12`,
                PATHS: paths,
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
            status: r.status,
            out: r.stdout + r.stderr,
            tests: xml === null ? null : listed(xml),
            xml,
            args: xml === null ? null : readFileSync(join(root, 'args.txt'), 'utf8').trim(),
            left: existsSync(join(dir, '.mutate-changed-phpunit.xml')),
            env: readFileSync(join(temp, 'env'), 'utf8'),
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
    assert.match(r.out, new RegExp(`built on commit ${'a'.repeat(40)}`))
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
