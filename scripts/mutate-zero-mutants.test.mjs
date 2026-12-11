// Run with `node --test scripts/*.test.mjs`. Covers which runs the `mutate` job's `Check the mutation run` step lets
// pass with zero mutants (UAMS-Web/uams-ci-workflows#159). The step's own bash is read out of the workflow and run under
// `bash -eo pipefail`, with a `php` on the PATH that answers the PCOV probe as told and otherwise stands in for the
// check script by failing, so a status of 0 means the step accepted the zero itself.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, delimiter } from 'node:path'
import { spawnSync } from 'node:child_process'
import { mutateJobsText } from './workflow-text.mjs'

const jobs = mutateJobsText()
const lines = jobs.slice(jobs.indexOf('\n  mutate:\n')).split('\n')

function checkScript() {
    const start = lines.findIndex((l) => l === '      - name: Check the mutation run')
    assert.notEqual(start, -1, 'no check step')
    const at = lines.findIndex((l, i) => i > start && l === '        run: |')
    assert.notEqual(at, -1, 'the check step has no run block')
    let end = at + 1
    while (end < lines.length && (lines[end] === '' || lines[end].startsWith('          '))) end++
    return lines
        .slice(at + 1, end)
        .map((l) => l.slice(10))
        .join('\n')
}

const marked = '<?php\n// @pest-mutate-ignore: RemoveMethodCall\nclass A {}\n'
const unmarked = '<?php\ninterface B {}\n'
const zero = '  0 Mutations for 0 Files created\n'

function check({ mode, paths = '', files = {}, pcov = true, log = zero }) {
    const dir = mkdtempSync(join(tmpdir(), 'mutate-zero-'))
    try {
        for (const [path, text] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, path)), { recursive: true })
            writeFileSync(join(dir, path), text)
        }
        writeFileSync(join(dir, 'mutate.log'), log)
        const bin = join(dir, 'bin')
        mkdirSync(bin)
        writeFileSync(join(bin, 'php'), `#!/bin/sh\nif [ "$1" = "-r" ]; then exit ${pcov ? 0 : 1}; fi\necho "check-mutation-run stub"\nexit 1\n`, { mode: 0o755 })
        const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', checkScript()], {
            cwd: dir,
            encoding: 'utf8',
            env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, MODE: mode, PATHS: paths },
        })
        return { status: r.status, out: r.stdout + r.stderr }
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}

test('a shard whose named files are all marked passes with zero mutants, naming them', () => {
    const r = check({ mode: 'shard', paths: 'src/A.php,src/C.php', files: { 'src/A.php': marked, 'src/C.php': marked } })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /holds no mutable code/)
    assert.match(r.out, /src\/A\.php\n\s+src\/C\.php/)
})

test('a shard with zero mutants and no PCOV fails', () => {
    const r = check({ mode: 'shard', paths: 'src/A.php', files: { 'src/A.php': marked }, pcov: false })
    assert.equal(r.status, 1, r.out)
    assert.match(r.out, /check-mutation-run stub/)
})

test('a shard with zero mutants naming a path that does not exist fails', () => {
    const r = check({ mode: 'shard', paths: 'src/A.php,src/Gone.php', files: { 'src/A.php': marked } })
    assert.equal(r.status, 1, r.out)
    assert.match(r.out, /src\/Gone\.php, which is not a file in the checkout/)
})

test('a shard with zero mutants naming an unmarked file fails', () => {
    const r = check({ mode: 'shard', paths: 'src/A.php,src/B.php', files: { 'src/A.php': marked, 'src/B.php': unmarked } })
    assert.equal(r.status, 1, r.out)
    assert.match(r.out, /src\/B\.php, which carries no @pest-mutate-ignore marker/)
})

test('a whole-tree run with zero mutants fails', () => {
    const r = check({ mode: 'full', paths: 'src/A.php', files: { 'src/A.php': marked } })
    assert.equal(r.status, 1, r.out)
    assert.match(r.out, /check-mutation-run stub/)
})

test('changed files with zero mutants pass with PCOV and fail without it', () => {
    assert.equal(check({ mode: 'changed', paths: 'src/B.php', files: { 'src/B.php': unmarked } }).status, 0)
    assert.equal(check({ mode: 'changed', paths: 'src/B.php', files: { 'src/B.php': unmarked }, pcov: false }).status, 1)
})

test('a shard that created mutants is left to check-mutation-run.php', () => {
    const r = check({ mode: 'shard', paths: 'src/A.php', files: { 'src/A.php': marked }, log: '  12 Mutations for 1 Files created\n' })
    assert.equal(r.status, 1, r.out)
    assert.match(r.out, /check-mutation-run stub/)
})
