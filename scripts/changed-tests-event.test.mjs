// Run with `node --test scripts/*.test.mjs`. The `changed-tests` job does its work only on a pull request
// (UAMS-Web/uams-ci-workflows#174): its first step decides from the event, and every later step but the PHP pin read is
// gated on that decision, so a push, a schedule or a manual dispatch checks out and installs nothing and the job passes.
// These tests run the job's own step text, read out of `ci.yml`, under bash. Measured on macOS and in CI on Ubuntu.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { join, dirname, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { jobBlocks } from './php-pin.mjs'

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows')
const ci = readFileSync(join(dir, 'ci.yml'), 'utf8').replace(/\r\n/g, '\n')
const job = jobBlocks(ci)['changed-tests']
const GATE = "if: steps.event.outputs.compare == 'true'"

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

for (const event of ['pull_request', 'pull_request_target']) {
    test(`a ${event} run compares`, () => {
        const r = runStep('Find a pull request to compare', { EVENT: event })
        assert.equal(r.status, 0, r.stderr)
        assert.equal(r.output, 'compare=true\n')
    })
}

for (const event of ['push', 'schedule', 'workflow_dispatch', 'merge_group']) {
    test(`a ${event} run does not compare, and the step passes`, () => {
        const r = runStep('Find a pull request to compare', { EVENT: event })
        assert.equal(r.status, 0, r.stderr)
        assert.equal(r.output, 'compare=false\n')
        assert.match(r.stdout, new RegExp(`^${event} is not a pull request, so there is nothing to compare`, 'm'))
    })
}

test('the decision is the first step, and reads the event through the environment', () => {
    const steps = job.split(/^ {6}- /m).slice(1)
    assert.match(steps[0], /^name: Find a pull request to compare\n {8}id: event\n/)
    assert.match(steps[0], /^ {10}EVENT: \$\{\{ github\.event_name \}\}$/m)
    assert.doesNotMatch(runOf('Find a pull request to compare'), /\$\{\{/)
})

test('every step after the decision but the PHP pin read is gated on it, the checkout and the setup action included', () => {
    const steps = job.split(/^ {6}- /m).slice(2)
    assert.ok(steps.length >= 5, `read ${steps.length} steps after the decision`)
    for (const s of steps) {
        if (s.startsWith('name: Read the PHP pin')) continue
        // The extensions step (#206) also waits for a declared extension; it still waits on the decision first.
        const withExtensions = s.startsWith('name: Install the declared PHP extensions') && s.includes("\n        if: steps.event.outputs.compare == 'true' && inputs.extensions != ''\n")
        assert.ok(withExtensions || s.startsWith(GATE) || s.includes(`\n        ${GATE}\n`), s.split('\n')[0])
    }
    assert.ok(steps.some((s) => s.startsWith(`${GATE}\n        uses: actions/checkout@v7`)), 'checkout is not gated')
    assert.ok(steps.some((s) => s.startsWith(`${GATE}\n        uses: ./.github/actions/setup`)), 'setup is not gated')
})

test('the job condition is the input alone, so a push still reports the job as run and passing', () => {
    assert.match(job, /^ {4}if: inputs\.changed-tests$/m)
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
