// Run with `node --test scripts/*.test.mjs`. Covers the time limit the `mutate` job puts on its `Run mutation testing`
// step (UAMS-Web/uams-ci-workflows#151). A job that reaches its `timeout-minutes` is cancelled, and `continue-on-error`
// does not turn a cancelled job into `success`, so under `mutate-advisory` a shard that ran out of time failed the
// caller's `Chain result`. The step is held to a limit under the job's timeout instead, so it fails like any other
// failure. The limit step's own bash is read out of the workflow and run under `bash -eo pipefail`.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { mutateJobsText } from './workflow-text.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const jobs = mutateJobsText()
const mutateJob = jobs.slice(jobs.indexOf('\n  mutate:\n'))

/** The lines of the step named `name` in the mutate job, from its `- name:` line to the next step. */
function stepBlock(name) {
    const lines = mutateJob.split('\n')
    const start = lines.findIndex((l) => l === `      - name: ${name}`)
    assert.notEqual(start, -1, `no step named ${name}`)
    let end = start + 1
    while (end < lines.length && !/^ {6}(- |#)/.test(lines[end])) end++
    return lines.slice(start, end)
}

const limit = stepBlock('Set the time limit of the mutation run')
const run = stepBlock('Run mutation testing')
const jobTimeout = /^ {4}timeout-minutes: (.+)$/m.exec(mutateJob)?.[1]

function limitScript() {
    const at = limit.findIndex((l) => l === '        run: |')
    assert.notEqual(at, -1, 'the limit step has no run block')
    return limit
        .slice(at + 1)
        .map((l) => l.slice(10))
        .join('\n')
}

// The step's bash with the job started `usedSeconds` ago, and the minutes it wrote
function minutesLeft(jobMinutes, usedSeconds) {
    const dir = mkdtempSync(join(tmpdir(), 'mutate-run-limit-'))
    try {
        const output = join(dir, 'output')
        writeFileSync(output, '')
        writeFileSync(join(dir, 'job-start.txt'), `${Math.floor(Date.now() / 1000) - usedSeconds}\n`)
        const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', limitScript()], {
            encoding: 'utf8',
            env: { ...process.env, JOB_MINUTES: String(jobMinutes), RUNNER_TEMP: dir, GITHUB_OUTPUT: output },
        })
        assert.equal(r.status, 0, r.stderr)
        return Number(/^minutes=(\d+)$/m.exec(readFileSync(output, 'utf8'))[1])
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}

test('the run step takes its timeout from the step that computes the limit, and that step runs before it', () => {
    assert.ok(run.includes('        timeout-minutes: ${{ fromJSON(steps.limit.outputs.minutes) }}'))
    assert.ok(limit.includes('        id: limit'))
    assert.ok(mutateJob.indexOf('- name: Set the time limit of the mutation run') < mutateJob.indexOf('- name: Run mutation testing'))
})

test('the clock starts after the checkout and before the limit is read', () => {
    const at = (needle) => mutateJob.indexOf(needle)
    assert.ok(at('uses: actions/checkout') < at('- name: Record when the job started'))
    assert.ok(at('- name: Record when the job started') < at('- name: Set the time limit of the mutation run'))
})

test('the limit step reads the same timeout expression the job carries', () => {
    assert.ok(jobTimeout, 'the mutate job has a timeout-minutes')
    assert.ok(limit.includes(`          JOB_MINUTES: ${jobTimeout}`), 'JOB_MINUTES differs from the job timeout-minutes')
})

test('the limit is the job timeout less the time used and five minutes', () => {
    assert.equal(minutesLeft(45, 0), 40)
    assert.equal(minutesLeft(45, 125), 38)
    assert.equal(minutesLeft(180, 600), 165)
})

test('the limit is never under one minute', () => {
    assert.equal(minutesLeft(45, 45 * 60), 1)
    assert.equal(minutesLeft(5, 0), 1)
    assert.equal(minutesLeft(45, 99999), 1)
})

test('the test reads the real workflow: the file it reads is the one on disk', () => {
    const onDisk = readFileSync(join(here, '..', '.github', 'workflows', 'mutate.yml'), 'utf8')
    assert.ok(onDisk.includes('Set the time limit of the mutation run'))
})
