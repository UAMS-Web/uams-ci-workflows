// Run with `node --test scripts/*.test.mjs`. Covers the `no-em-dashes` job of UAMS-Web/uams-ci-workflows#224 by
// reading the workflow's own text: the job is always on, runs the synced script on Linux by default, and the `result`
// job waits for it, so a caller that has not recorded its existing prose in `.github/no-em-dash-baseline.json` is
// failed by the script's exit status rather than skipped past. The script's own behavior (naming the file and line,
// honoring the baseline) is tested in UAMS-Web/uams-claude-skills, where it lives.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { declaredInputs } from './chain-result.mjs'
import { jobBlocks } from './php-pin.mjs'
import { chainText } from './workflow-text.mjs'

const text = chainText()
const job = jobBlocks(text)['no-em-dashes']

describe('the no-em-dashes job', () => {
    it('exists, with the check name the wiki lists', () => {
        assert.notEqual(job, undefined)
        assert.match(job, /name: No em dashes in durable records \(\$\{\{ matrix\.os \}\}\)/)
    })

    it('runs the synced script and nothing else', () => {
        assert.match(job, /- run: node \.claude\/skills\/writing-comments\/scripts\/check-no-em-dashes\.mjs\n/)
        assert.equal((job.match(/^ {6}- run:/gm) ?? []).length, 1)
    })

    it('is always on: no `if:` and no input of its own', () => {
        assert.doesNotMatch(job, /^ {4}if:/m)
        assert.ok(!Object.hasOwn(declaredInputs(text), 'no-em-dashes'))
        assert.ok(Object.hasOwn(declaredInputs(text), 'spell'), 'control: declaredInputs sees an input that exists')
    })

    it('runs on Linux unless a caller lists it in windows-jobs or all-platform-jobs', () => {
        assert.match(job, /# Legs: Linux only\./)
        assert.match(job, /contains\(format\(' \{0\} ', inputs\.all-platform-jobs\), ' no-em-dashes '\)/)
        assert.match(job, /contains\(format\(' \{0\} ', inputs\.windows-jobs\), ' no-em-dashes '\)/)
    })

    it('is in the result job needs and is not in its skipped-by-design list', () => {
        assert.match(text, /needs: \[[^\]]*\bno-emoji, no-em-dashes, aggregate-needs\b[^\]]*\]/)
        assert.ok(!text.includes("'no-em-dashes ' || ''"))
    })
})
