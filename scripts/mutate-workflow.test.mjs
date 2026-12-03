// Run with `node --test scripts/*.test.mjs`. The mutation jobs moved from `ci.yml` to `mutate.yml`, which `ci.yml` calls
// as its `mutation` job (UAMS-Web/uams-ci-workflows#100). These tests keep the two entry points the same: every input
// `mutate.yml` declares is declared by `ci.yml` with the same type and default, the `mutation` job passes each one on
// under its own name, and the secret is passed on.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
