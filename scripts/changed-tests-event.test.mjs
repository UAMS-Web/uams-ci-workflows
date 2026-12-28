// Run with `node --test scripts/*.test.mjs`. The `changed-tests` job runs only on a pull request
// (UAMS-Web/uams-ci-workflows#174, #273): its `if:` reads the event, so a push, a schedule or a manual dispatch starts no
// runner for it, and the `result` job accepts that skip under the same condition and no other. These tests evaluate the
// job's own `if:` and run its compare step, both read out of `ci.yml`.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { join, dirname, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chainResult, defaultInputs } from './chain-result.mjs'
import { conditionHolds } from './check-runner-legs.mjs'
import { jobBlocks } from './php-pin.mjs'
import { chainText } from './workflow-text.mjs'

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows')
const ci = readFileSync(join(dir, 'ci.yml'), 'utf8').replace(/\r\n/g, '\n')
const job = jobBlocks(ci)['changed-tests']

/** The `run:` block of the named step of the job, with its indentation removed. */
const runOf = (name) => {
    const at = job.indexOf(`- name: ${name}\n`)
    assert.notEqual(at, -1, `no step named ${name}`)
    const rest = job.slice(at).split('\n')
    const runLine = rest.findIndex((l) => /^ {8}run: \|$/.test(l))
    assert.notEqual(runLine, -1, `step ${name} has no run: block`)
    const lines = []
    for (const line of rest.slice(runLine + 1)) {
        if (line !== '' && !line.startsWith('          ')) break
        lines.push(line.slice(10))
    }
    return lines.join('\n')
}

/** Runs a step's text under bash in a fresh directory, with stand-in commands first on PATH. */
const runStep = (name, env) => {
    const work = mkdtempSync(join(tmpdir(), 'changed-tests-'))
    try {
        const bin = join(work, 'bin')
        mkdirSync(bin)
        // The stand-in `node` records its arguments, one a line.
        writeFileSync(join(bin, 'node'), `#!/usr/bin/env bash\nprintf 'ARG:%s\\n' "$@"\n`)
        chmodSync(join(bin, 'node'), 0o755)
        const output = join(work, 'output')
        writeFileSync(output, '')
        const out = spawnSync('bash', ['-e', '-c', runOf(name)], {
            cwd: work,
            env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, GITHUB_OUTPUT: output, ...env },
            encoding: 'utf8',
        })
        return { status: out.status, stdout: out.stdout, stderr: out.stderr, output: readFileSync(output, 'utf8') }
    } finally {
        rmSync(work, { recursive: true, force: true })
    }
}

const condition = job.match(/^ {4}if: (.+)$/m)[1]
const defaults = defaultInputs(chainText())

for (const [event, runs] of [['pull_request', true], ['pull_request_target', true], ['push', false], ['schedule', false], ['workflow_dispatch', false], ['merge_group', false]]) {
    test(`a ${event} run ${runs ? 'starts' : 'does not start'} the job, and the result job accepts the skip only where it does not`, () => {
        assert.equal(conditionHolds(condition, defaults, event), runs)
        const r = chainResult(chainText(), { 'changed-tests': 'skipped' }, defaults, event)
        assert.equal(r.status, runs ? 1 : 0, r.stdout)
        if (runs) assert.match(r.stdout, /::error::changed-tests reported skipped/)
    })
}

test('with the input off, no event starts the job and the skip is accepted', () => {
    const off = { ...defaults, 'changed-tests': false }
    for (const event of ['pull_request', 'push']) {
        assert.equal(conditionHolds(condition, off, event), false, event)
        assert.equal(chainResult(chainText(), { 'changed-tests': 'skipped' }, off, event).status, 0, event)
    }
})

test('a failed or cancelled job fails the result on every event', () => {
    for (const event of ['pull_request', 'push']) {
        for (const result of ['failure', 'cancelled']) assert.equal(chainResult(chainText(), { 'changed-tests': result }, defaults, event).status, 1, `${event} ${result}`)
    }
})

test('on a pull request the compare step runs the script as before, one --tests per path', () => {
    const r = runStep('Changed tests against base', { TEST_PATHS: 'tests/Unit tests/Integration' })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(
        r.stdout,
        'ARG:.claude/skills/pest-testing/scripts/changed-tests-against-base.mjs\nARG:--tests\nARG:tests/Unit\nARG:--tests\nARG:tests/Integration\n',
    )
})

test('on a pull request an empty path list still fails the compare step', () => {
    const r = runStep('Changed tests against base', { TEST_PATHS: '' })
    assert.equal(r.status, 1)
    assert.match(r.stdout, /changed-tests is on but changed-tests-paths is empty/)
})
