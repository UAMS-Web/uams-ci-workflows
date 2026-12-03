// Run with `node --test scripts/*.test.mjs`. The mutation jobs moved from `ci.yml` to `mutate.yml`, which `ci.yml` calls
// as its `mutation` job (UAMS-Web/uams-ci-workflows#100). These tests keep the two entry points the same: every input
// `mutate.yml` declares is declared by `ci.yml` with the same type and default, the `mutation` job passes each one on
// under its own name, and the secret is passed on.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { declaredInputs, declaredSecrets } from './chain-result.mjs'
import { jobBlocks } from './php-pin.mjs'

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows')
const read = (name) => readFileSync(join(dir, name), 'utf8').replace(/\r\n/g, '\n')
const ci = read('ci.yml')
const mutate = read('mutate.yml')
const inner = declaredInputs(mutate)
const outer = declaredInputs(ci)

test('mutate.yml declares inputs, and each is declared by ci.yml with the same type and default', () => {
    assert.ok(Object.keys(inner).length >= 20, `read ${Object.keys(inner).length} inputs`)
    for (const [name, spec] of Object.entries(inner)) {
        assert.ok(name in outer, `ci.yml does not declare ${name}`)
        assert.deepEqual(outer[name], spec, name)
    }
})

test('the mutation job passes every input of mutate.yml on, by the same name, and nothing else', () => {
    const job = jobBlocks(ci).mutation
    const passed = [...job.matchAll(/^ {6}([A-Za-z0-9_-]+): \$\{\{ inputs\.([A-Za-z0-9_-]+) \}\}$/gm)]
    for (const [, key, value] of passed) assert.equal(key, value, `${key} is passed as ${value}`)
    assert.deepEqual(passed.map((m) => m[1]).sort(), Object.keys(inner).sort())
    assert.match(job, /^ {4}uses: \.\/\.github\/workflows\/mutate\.yml$/m)
})

test('the secret is declared by both workflows and passed by name', () => {
    assert.deepEqual(declaredSecrets(mutate), declaredSecrets(ci))
    assert.ok('mutate-submodules-token' in declaredSecrets(mutate))
    assert.match(jobBlocks(ci).mutation, /^ {6}mutate-submodules-token: \$\{\{ secrets\.mutate-submodules-token \}\}$/m)
})

test('the mutation job waits for rector and phpstan, and is skipped only when mutate and mutate-ignore are both off', () => {
    const job = jobBlocks(ci).mutation
    assert.match(job, /^ {4}needs: \[rector, phpstan\]$/m)
    assert.match(job, /^ {4}if: inputs\.mutate \|\| inputs\.mutate-ignore$/m)
})

test('control: an input dropped from the mutation job is reported', () => {
    const job = jobBlocks(ci).mutation.replace(/^ {6}mutate-paths: .*\n/m, '')
    const passed = [...job.matchAll(/^ {6}([A-Za-z0-9_-]+): \$\{\{ inputs\./gm)].map((m) => m[1])
    assert.notDeepEqual(passed.sort(), Object.keys(inner).sort())
})

// `mutate-parallel` (UAMS-Web/uams-ci-workflows#103): the step's own command is run with a stand-in `composer` that
// prints the arguments it receives, so the test reads what the step really passes, for each mode and both values.
const stepCommand = () => {
    const at = mutate.indexOf('- name: Run mutation testing')
    const run = mutate.indexOf('        run: |\n', at)
    const body = mutate.slice(run + '        run: |\n'.length).split('\n')
    const lines = []
    for (const line of body) {
        if (line !== '' && !line.startsWith('          ')) break
        lines.push(line.slice(10))
    }
    return lines.join('\n')
}

const argsFor = (mode, parallel) => {
    const dirTmp = mkdtempSync(join(tmpdir(), 'mutate-parallel-'))
    try {
        const script = `composer() { printf 'ARGS:%s\n' "$*"; }\n${stepCommand()}`
        const out = spawnSync('bash', ['-c', script], {
            cwd: dirTmp,
            env: { ...process.env, MODE: mode, PATHS: 'src/A.php src/B.php', PARALLEL: parallel },
            encoding: 'utf8',
        })
        assert.equal(out.status, 0, out.stderr)
        return out.stdout.match(/^ARGS:(.*)$/m)[1].replace(/\r$/, '')
    } finally {
        rmSync(dirTmp, { recursive: true, force: true })
    }
}

test('mutate-parallel is a boolean that defaults to false', () => {
    assert.deepEqual(inner['mutate-parallel'], outer['mutate-parallel'])
    assert.equal(inner['mutate-parallel'].type, 'boolean')
    assert.equal(String(inner['mutate-parallel'].default), 'false')
})

test('with mutate-parallel false the step runs the old command in every mode', () => {
    assert.equal(argsFor('changed', 'false'), 'mutate -- --min=100 --ignore-min-score-on-zero-mutations --path=src/A.php src/B.php')
    assert.equal(argsFor('shard', 'false'), 'mutate -- --min=100 --ignore-min-score-on-zero-mutations --path=src/A.php src/B.php')
    assert.equal(argsFor('full', 'false'), 'mutate -- --min=100')
})

test('with mutate-parallel true the step adds --parallel in every mode', () => {
    assert.equal(argsFor('changed', 'true'), 'mutate -- --min=100 --ignore-min-score-on-zero-mutations --parallel --path=src/A.php src/B.php')
    assert.equal(argsFor('shard', 'true'), 'mutate -- --min=100 --ignore-min-score-on-zero-mutations --parallel --path=src/A.php src/B.php')
    assert.equal(argsFor('full', 'true'), 'mutate -- --min=100 --parallel')
})

test('control: the harness tells a parallel command from a serial one', () => {
    assert.notEqual(argsFor('full', 'true'), argsFor('full', 'false'))
})

// The workflow files carry no pictographic glyph (UAMS-Web/uams-ci-workflows#105): a byte-for-byte copy of them sits where
// the shared no-emoji check runs, so the mutant marks are matched by their bytes instead. The ranges are the ones the ticket names.
const GLYPH = /[\u2600-\u27BF\u2A00-\u2AFF\u2B00-\u2BFF]/
const glyphLines = (text) => text.split('\n').flatMap((line, i) => (GLYPH.test(line) ? [i + 1] : []))

test('ci.yml and mutate.yml hold no pictographic glyph', () => {
    assert.deepEqual(glyphLines(ci), [], 'ci.yml')
    assert.deepEqual(glyphLines(mutate), [], 'mutate.yml')
})

test('control: the glyph check finds the two marks the step used to carry', () => {
    assert.deepEqual(glyphLines('a\nb ' + String.fromCodePoint(0x2713) + ' c\n' + String.fromCodePoint(0x2A2F)), [2, 3])
    assert.deepEqual(glyphLines('plain\ntext'), [])
})
