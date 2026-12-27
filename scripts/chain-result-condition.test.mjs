// `Chain result` runs when a needed job failed or was skipped, and leaves a canceled run without asking for a runner
// (UAMS-Web/uams-ci-workflows#287). What GitHub reports for a canceled run is read from real runs, not here.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { jobBlocks } from './php-pin.mjs'

const text = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

test('the result job runs unless the whole run is canceled', () => {
    assert.equal(jobBlocks(text).result.match(/^ {4}if: (.+)$/m)?.[1], '${{ !cancelled() }}')
})

test('the example of a caller\'s `CI` job keeps `always()`, since a ruleset requires that check', () => {
    assert.match(text, /^# {7}name: CI\n# {7}needs: \[checks\]\n# {7}if: always\(\)$/m)
})
