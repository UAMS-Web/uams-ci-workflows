// Run with `node --test scripts/*.test.mjs`. Covers the shared coverage run of UAMS-Web/uams-ci-workflows#82 by running
// the workflow's own steps, extracted from `.github/workflows/ci.yml`:
//
// - the `mutate-coverage` job's gate, which decides from the input and the caller's event whether the report is made;
// - its two suite steps, which fail naming the path when a command exits 0 without writing a report;
// - the `mutate` job's `Point the mutation run at the shared coverage report` step, which fails a shard whose
//   report is not there instead of letting it mutate with no coverage;
// - the wiring: the job's place in `needs:`, the three inputs' defaults, and the `result` job's treatment of the job.
//
// The merge itself is `merge-coverage.test.mjs`.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chainResult, declaredInputs, defaultInputs, runStep, stepOf } from './chain-result.mjs'
import { conditionHolds } from './check-runner-legs.mjs'
import { jobBlocks } from './php-pin.mjs'
import { chainText } from './workflow-text.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const text = chainText()
const defaults = defaultInputs(text)
const inputs = declaredInputs(text)

const gate = stepOf(text, 'mutate-coverage', 'Decide whether to produce the report')
const suite = stepOf(text, 'mutate-coverage', 'Run the suite under coverage')
const serial = stepOf(text, 'mutate-coverage', 'Run the serial tests under coverage')
const point = stepOf(text, 'mutate', 'Point the mutation run at the shared coverage report')
const download = stepOf(text, 'mutate', 'Download the shared coverage report')

const posix = (p) => p.replace(/\\/g, '/')

function scratch(fn) {
    const dir = mkdtempSync(join(tmpdir(), 'mutate-coverage-'))
    try {
        return fn(dir)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}

// The inputs

test('the input is a boolean off by default, and the commands and timeout have the defaults the issue measured', () => {
    assert.deepEqual(inputs['mutate-shared-coverage'], { type: 'boolean', default: false })
    assert.equal(inputs['mutate-coverage-serial-command'].default, '')
    assert.equal(inputs['mutate-coverage-timeout-minutes'].default, 180)
    assert.match(inputs['mutate-coverage-command'].default, /--parallel/)
    assert.match(inputs['mutate-coverage-command'].default, /--coverage-php="\$MUTATE_COVERAGE_OUT"/)
})

// The gate

function decide(event, shared) {
    return scratch((dir) => {
        const out = join(dir, 'out')
        writeFileSync(out, '')
        const r = runStep(gate.run, { GITHUB_OUTPUT: posix(out), EVENT: event, SHARED: shared })
        return { status: r.status, shared: readFileSync(out, 'utf8').trim(), stdout: r.stdout }
    })
}

test('the gate makes the report on a scheduled or dispatched run with the input on', () => {
    for (const event of ['schedule', 'workflow_dispatch']) {
        const r = decide(event, 'true')
        assert.equal(r.status, 0)
        assert.equal(r.shared, 'shared=true', event)
    }
})

test('the gate leaves the shards to run their own suite on every other event, and with the input off', () => {
    for (const event of ['pull_request', 'push', 'workflow_call', 'release']) {
        assert.equal(decide(event, 'true').shared, 'shared=false', event)
    }
    for (const event of ['schedule', 'workflow_dispatch', 'pull_request']) {
        const r = decide(event, 'false')
        assert.equal(r.shared, 'shared=false', event)
        assert.match(r.stdout, /mutate-shared-coverage is off/)
    }
})

test('the job starts only for a full pass that shares its report', () => {
    const condition = jobBlocks(text)['mutate-coverage'].match(/^ {4}if: (.+)$/m)[1]
    const on = { ...defaultInputs(text), mutate: true, 'mutate-shared-coverage': true }
    for (const event of ['schedule', 'workflow_dispatch']) {
        assert.equal(conditionHolds(condition, on, event), true, event)
        assert.equal(conditionHolds(condition, { ...on, 'mutate-shared-coverage': false }, event), false, event)
        assert.equal(conditionHolds(condition, { ...on, mutate: false }, event), false, event)
    }
    for (const event of ['pull_request', 'push', 'merge_group']) assert.equal(conditionHolds(condition, on, event), false, event)
})

test('the job needs no other job and exposes the gate', () => {
    const job = jobBlocks(text)['mutate-coverage']
    assert.doesNotMatch(job, /^ {4}needs:/m)
    assert.match(jobBlocks(text).mutation, /^ {4}needs: \[rector, phpstan\]$/m)
    assert.match(job, /^ {6}shared: \$\{\{ steps\.gate\.outputs\.shared \}\}$/m)
    // Every step after the gate waits on it, so a run that does not share pays for the gate and nothing else. The PHP
    // pin step is the exception: it is the byte copy every PHP job carries (`php-pin.test.mjs` pins that), has no
    // `if:` to carry, and only reads `composer.json`.
    const names = [...job.matchAll(/^ {6}- (?:name: (.+)|uses: .+)$/gm)]
    assert.ok(names.length >= 10, `read ${names.length} steps`)
    const ungated = job
        .split(/^ {6}- /m)
        .slice(2)
        .filter((step) => !/steps\.gate\.outputs\.shared == 'true'/.test(step) && !/^name: Read the PHP pin\r?\n/.test(step))
    assert.deepEqual(ungated, [])
})

// The suite steps

function runSuite(step, report, command) {
    return scratch((dir) => {
        const env = { COMMAND: command, MUTATE_COVERAGE_OUT: posix(join(dir, 'cov', report)) }
        mkdirSync(join(dir, 'cov'))
        const r = runStep(step.run, env)
        return { ...r, env }
    })
}

test('the suite step runs the command with the output path set, and passes when the command wrote a report', () => {
    const r = runSuite(suite, 'parallel.php', 'echo report > "$MUTATE_COVERAGE_OUT"')
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /Report: \d+ bytes/)
})

test('a command that exits 0 without writing a report fails the step, naming the path', () => {
    for (const [step, report] of [[suite, 'parallel.php'], [serial, 'serial.php']]) {
        const r = runSuite(step, report, 'true')
        assert.equal(r.status, 1)
        assert.ok(r.stdout.includes(`::error::`) && r.stdout.includes(r.env.MUTATE_COVERAGE_OUT), r.stdout)
    }
})

test('a command that fails fails the step, and an empty report is not a report', () => {
    assert.equal(runSuite(suite, 'parallel.php', 'exit 3').status, 3)
    assert.equal(runSuite(suite, 'parallel.php', ': > "$MUTATE_COVERAGE_OUT"').status, 1)
})

test('the serial step runs only when a serial command is given, and each step writes its own report', () => {
    assert.equal(serial.if, "steps.gate.outputs.shared == 'true' && inputs.mutate-coverage-serial-command != ''")
    assert.notEqual(suite.env.MUTATE_COVERAGE_OUT, serial.env.MUTATE_COVERAGE_OUT)
    const merge = jobBlocks(text)['mutate-coverage']
    assert.match(merge, /uses: \$\/\.github\/actions\/merge-coverage/)
    assert.match(merge, /mutate-coverage\/parallel\.php/)
    assert.match(merge, /format\('\{0\}\/mutate-coverage\/serial\.php', runner\.temp\)/)
})

// The shards

test('every mutate shard needs the coverage job, and the report steps run only for a full pass that shares', () => {
    const job = jobBlocks(text).mutate
    assert.match(job, /^ {4}needs: \[mutate-plan, mutate-coverage\]$/m)
    const condition = "needs.mutate-coverage.outputs.shared == 'true' && steps.select.outputs.mode != 'none'"
    assert.equal(download.if, condition)
    assert.equal(point.if, condition)
})

function pointAt(report, seconds = '5328') {
    return scratch((dir) => {
        const path = join(dir, 'report.php')
        if (report !== null) writeFileSync(path, report)
        const envFile = join(dir, 'env')
        writeFileSync(envFile, '')
        const r = runStep(point.run, { REPORT: posix(path), DOWNLOAD: 'success', SUITE_SECONDS: seconds, GITHUB_ENV: posix(envFile) })
        return { ...r, path: posix(path), exported: readFileSync(envFile, 'utf8') }
    })
}

test('a shard that finds the report exports its path and says it runs no initial suite', () => {
    const r = pointAt('<?php return 1;')
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(r.exported.trim().split(/\r?\n/), [`PEST_MUTATE_COVERAGE_REPORT=${r.path}`, 'PEST_MUTATE_SUITE_SECONDS=5328'])
    assert.match(r.stdout, /runs no initial suite/)
})

test('a shard whose report is missing or empty fails, naming the path, and exports nothing', () => {
    for (const report of [null, '']) {
        const r = pointAt(report)
        assert.equal(r.status, 1, String(report))
        assert.ok(r.stdout.includes(r.path), r.stdout)
        assert.match(r.stdout, /would mutate with no coverage/)
        assert.equal(r.exported, '')
    }
})

test('a shard with no usable suite seconds fails, naming the value, and exports nothing', () => {
    for (const seconds of ['', '0', 'abc', '-3', '12.5']) {
        const r = pointAt('<?php return 1;', seconds)
        assert.equal(r.status, 1, JSON.stringify(seconds))
        assert.ok(r.stdout.includes(`'${seconds}' suite seconds`), r.stdout)
        assert.equal(r.exported, '')
    }
})

const total = stepOf(text, 'mutate-coverage', 'Total the suite seconds')

test('the suite steps record their seconds beside the report, and the total turns them into serial seconds', () => {
    for (const step of [suite, serial]) assert.match(step.run, /> "\$MUTATE_COVERAGE_OUT\.seconds"/)
    assert.equal(total.if, "steps.gate.outputs.shared == 'true'")
    assert.match(jobBlocks(text)['mutate-coverage'], /suite-seconds: \$\{\{ steps\.seconds\.outputs\.seconds \}\}/)
    // Seconds of serial work: the first command's seconds times the processes, plus the serial command's seconds.
    const cases = [
        [{ 'parallel.php.seconds': '5129' }, '0', 20516],
        [{ 'parallel.php.seconds': '5129', 'serial.php.seconds': '199' }, '0', 20715],
        [{ 'parallel.php.seconds': '5129', 'serial.php.seconds': '199' }, '9755', 9755],
    ]
    for (const [files, given, expected] of cases) {
        scratch((dir) => {
            for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), `${value}\n`)
            const out = join(dir, 'out')
            writeFileSync(out, '')
            const r = runStep(total.run, { DIR: posix(dir), GITHUB_OUTPUT: posix(out), GIVEN: given, PROCESSES: '4' })
            assert.equal(r.status, 0, r.stderr)
            assert.equal(readFileSync(out, 'utf8').trim(), `seconds=${expected}`, JSON.stringify([files, given]))
        })
    }
})

test('mutate-coverage-suite-seconds is a number that defaults to 0, which means estimate', () => {
    assert.deepEqual(inputs['mutate-coverage-suite-seconds'], { type: 'number', default: 0 })
})

test('the download tolerates its own failure so the next step can name the missing report', () => {
    assert.equal(stepOf(text, 'mutate', 'Download the shared coverage report').run, null)
    const job = jobBlocks(text).mutate
    assert.match(job, /id: coverage\n {8}continue-on-error: true\n {8}uses: actions\/download-artifact@v\d+/)
})

test('the report the shards download is the one the coverage job uploads, by name', () => {
    const up = jobBlocks(text)['mutate-coverage'].match(/upload-artifact@v\d+\n {8}with:\n {10}name: (\S+)/)
    const down = jobBlocks(text).mutate.match(/download-artifact@v\d+\n {8}with:\n {10}name: (\S+)/)
    assert.ok(up && down)
    assert.equal(up[1], down[1])
})

// The result job

test('the result job needs the mutation job, which holds the coverage job, and accepts its skip only when mutate and mutate-ignore are off', () => {
    assert.match(jobBlocks(text).result, /needs: \[[^\]]*\bmutation\b[^\]]*\]/)
    assert.equal(chainResult(text, {}, defaults).status, 0)
    assert.equal(chainResult(text, { mutation: 'failure' }, defaults).status, 1)
    assert.equal(chainResult(text, { mutation: 'skipped' }, defaults).status, 1)
    const off = { ...defaults, mutate: false, 'mutate-ignore': false }
    assert.equal(chainResult(text, { mutation: 'skipped' }, off).status, 0)
    assert.equal(chainResult(text, { mutation: 'skipped' }, { ...off, 'mutate-ignore': true }).status, 1)
})

test('mutate-advisory does not keep a failing coverage job out of the result', () => {
    const r = chainResult(text, { mutation: 'failure' }, { ...defaults, 'mutate-advisory': true })
    assert.equal(r.status, 1)
})
