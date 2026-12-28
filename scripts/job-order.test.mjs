// The chain's jobs start side by side: a job that waits for another adds that job's wait for a runner to its own. Only the PHP mutation
// jobs wait, because a mutation run is the longest job of the chain, and `result` waits for every job.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { jobBlocks } from './php-pin.mjs'

const jobs = jobBlocks(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'))
const needsOf = (id) => jobs[id].match(/^ {4}needs: \[(.+)\]$/m)?.[1].split(', ') ?? []

test('only the PHP mutation jobs and the result job wait for another job', () => {
    const waiting = Object.keys(jobs).filter((id) => /^ {4}needs:/m.test(jobs[id])).sort()
    assert.deepEqual(waiting, ['mutation', 'mutation-smoke', 'result'])
    assert.deepEqual(needsOf('mutation'), ['rector', 'phpstan'])
    assert.deepEqual(needsOf('mutation-smoke'), ['rector'])
})

test('the result job waits for every other job, so a red one still fails the chain', () => {
    assert.deepEqual(needsOf('result').sort(), Object.keys(jobs).filter((id) => id !== 'result').sort())
})

test('no job reads the result of a job it does not wait for', () => {
    for (const [id, text] of Object.entries(jobs)) {
        const code = text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n')
        for (const [, read] of code.matchAll(/\bneeds\.([a-z-]+)\.(?:result|outputs)/g)) assert.ok(needsOf(id).includes(read), `${id} reads ${read}`)
    }
})
