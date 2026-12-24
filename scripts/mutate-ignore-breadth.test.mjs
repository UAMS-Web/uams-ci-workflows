// Run with `node --test scripts/*.test.mjs`. The `mutate-ignore-breadth` job (UAMS-Web/uams-ci-workflows#173) runs the
// `pest-testing` skill's check-mutate-ignore-breadth.php in the chain. These tests run the job's own step text, read out
// of `mutate.yml`, under bash: the step that looks for the script, and the step that runs it, with a stand-in `php` that
// exits with the status the real script gives, so a finding (exit 1) or a run that could not measure (exit 2) is shown
// failing the step.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { join, dirname, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { declaredInputs } from './chain-result.mjs'
import { jobBlocks } from './php-pin.mjs'

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows')
const read = (name) => readFileSync(join(dir, name), 'utf8').replace(/\r\n/g, '\n')
const mutate = read('mutate.yml')
const job = jobBlocks(mutate)['mutate-ignore-breadth']
const SCRIPT = '.claude/skills/pest-testing/scripts/check-mutate-ignore-breadth.php'

/** The `run:` text of the named step of the job, block or single line, with its indentation removed. */
const runOf = (name) => {
    const at = job.indexOf(`- name: ${name}\n`)
    assert.notEqual(at, -1, `no step named ${name}`)
    const rest = job.slice(at).split('\n')
    const runLine = rest.findIndex((l) => /^ {8}run: /.test(l))
    assert.notEqual(runLine, -1, `step ${name} has no run:`)
    const first = rest[runLine].replace(/^ {8}run: /, '')
    if (first !== '|') return first
    const lines = []
    for (const line of rest.slice(runLine + 1)) {
        if (line !== '' && !line.startsWith('          ')) break
        lines.push(line.slice(10))
    }
    return lines.join('\n')
}

/** Runs a step's text under bash in a fresh directory, with a stand-in `php` first on PATH. Measured on macOS only. */
const runStep = (name, { withScript, files = {}, phpExit = 0, paths = '' }) => {
    const work = mkdtempSync(join(tmpdir(), 'breadth-'))
    try {
        const bin = join(work, 'bin')
        mkdirSync(bin)
        // The stand-in `php` records its arguments, one a line, and exits with the status given.
        writeFileSync(join(bin, 'php'), `#!/usr/bin/env bash\nprintf 'ARG:%s\\n' "$@"\nexit ${phpExit}\n`)
        chmodSync(join(bin, 'php'), 0o755)
        const repo = join(work, 'repo')
        mkdirSync(repo)
        if (withScript) {
            mkdirSync(join(repo, dirname(SCRIPT)), { recursive: true })
            writeFileSync(join(repo, SCRIPT), '<?php\n')
        }
        for (const [path, content] of Object.entries(files)) {
            mkdirSync(join(repo, dirname(path)), { recursive: true })
            writeFileSync(join(repo, path), content)
        }
        const output = join(work, 'output')
        writeFileSync(output, '')
        const out = spawnSync('bash', ['-e', '-c', runOf(name)], {
            cwd: repo,
            env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, GITHUB_OUTPUT: output, MUTATE_IGNORE_PATHS: paths },
            encoding: 'utf8',
        })
        return { status: out.status, stdout: out.stdout, stderr: out.stderr, output: readFileSync(output, 'utf8') }
    } finally {
        rmSync(work, { recursive: true, force: true })
    }
}

test('the job is in mutate.yml, runs when mutate does, and is Linux only by default', () => {
    assert.ok(job, 'mutate.yml has no mutate-ignore-breadth job')
    assert.match(job, /^ {4}if: inputs\.mutate$/m)
    assert.match(job, /^ {4}# Legs: Linux only\./m)
    assert.match(job, /\|\| '\["ubuntu-latest"\]'\) \}\}$/m)
})

test('the timeout comes from its input, clamped to 360, and the input defaults to 60', () => {
    assert.match(
        job,
        /^ {4}timeout-minutes: \$\{\{ inputs\.mutate-ignore-breadth-timeout-minutes > 360 && 360 \|\| inputs\.mutate-ignore-breadth-timeout-minutes \}\}$/m,
    )
    assert.deepEqual(declaredInputs(mutate)['mutate-ignore-breadth-timeout-minutes'], { type: 'number', default: 60 })
})

test('a caller with the script gets present=true', () => {
    const r = runStep('Find the breadth check', { withScript: true })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.output, 'present=true\n')
})

test('a caller without the script gets present=false and a notice, and the step passes', () => {
    const r = runStep('Find the breadth check', { withScript: false })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.output, 'present=false\n')
    assert.match(r.stdout, /^::notice::No \.claude\/skills\/pest-testing\/scripts\/check-mutate-ignore-breadth\.php/m)
})

for (const [reason, files] of Object.entries({
    'installed Pest skill': { '.claude/skills/pest-testing/SKILL.md': 'Pest' },
    'synced script': { '.claude/sync-manifest.jsonc': JSON.stringify({ files: [SCRIPT] }) },
    'existing baseline': { 'tests/mutate-ignore-breadth.baseline.json': '{}' },
    'empty script': { [SCRIPT]: '' },
})) {
    test(`the job rejects a missing or empty required script (${reason})`, () => {
        const r = runStep('Find the breadth check', { files })
        assert.equal(r.status, 1, r.stderr)
        assert.ok(r.stdout.includes('::error::'))
        assert.ok(r.stdout.includes(SCRIPT))
        assert.equal(r.output, '')
    })
}

test('an unrelated sync manifest does not require the Pest skill', () => {
    const r = runStep('Find the breadth check', { files: { '.claude/sync-manifest.jsonc': '{"files":[]}' } })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.output, 'present=false\n')
})

test('every step after the search, the pin read aside, runs only when the script is present', () => {
    const steps = job.split(/^ {6}- /m).slice(1)
    const after = steps.slice(steps.findIndex((s) => s.startsWith('name: Find the breadth check')) + 1)
    assert.ok(after.length >= 4, `read ${after.length} steps after the search`)
    for (const s of after) {
        if (s.startsWith('name: Read the PHP pin')) continue
        assert.match(s, /^ {8}if: steps\.script\.outputs\.present == 'true'$|^if: steps\.script\.outputs\.present == 'true'$/m, s.split('\n')[0])
    }
})

test('the measure step passes when the script exits 0, and hands it each path', () => {
    const r = runStep('Measure the annotations', { withScript: true, phpExit: 0, paths: 'includes src' })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout, `ARG:${SCRIPT}\nARG:includes\nARG:src\n`)
})

test('an empty path input passes the script no path', () => {
    const r = runStep('Measure the annotations', { withScript: true, phpExit: 0 })
    assert.equal(r.stdout, `ARG:${SCRIPT}\n`)
})

test('a finding outside the baseline (exit 1) fails the step', () => {
    assert.equal(runStep('Measure the annotations', { withScript: true, phpExit: 1 }).status, 1)
})

test('a run that could not measure (exit 2) fails the step', () => {
    assert.equal(runStep('Measure the annotations', { withScript: true, phpExit: 2 }).status, 2)
})
