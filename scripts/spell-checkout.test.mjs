// Run with `node --test scripts/spell-checkout.test.mjs`.
//
// A GitHub expression has no ternary, so `condition && a || b` stands in for one, and it gives `b` on every event when
// `a` is falsy. `&& 0 || 1` did that to the `spell` job's checkout depth (UAMS-Web/uams-ci-workflows#262): every pull
// request got a shallow checkout without the base branch, and the job failed. These tests read the depth the `spell`
// job asks for on each event, and refuse the same shape in every workflow and action file here.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { jobBlocks } from './php-pin.mjs'
import { chainText } from './workflow-text.mjs'

const GITHUB = fileURLToPath(new URL('../.github/', import.meta.url))

/** The `fetch-depth` expression of the `spell` job, without its `${{ }}`. */
function spellDepth(text) {
    const depth = /^\s+fetch-depth: \$\{\{ (.+) \}\}$/m.exec(jobBlocks(text).spell)
    assert.ok(depth, 'the `spell` job sets its checkout depth with an expression')
    return depth[1]
}

/** Evaluates an expression for one event. `&&`, `||`, `0`, `'0'` and `''` mean the same in JavaScript. */
const evaluate = (expression, event) =>
    String(new Function('startsWith', 'github', `return ${expression}`)((value, prefix) => value.startsWith(prefix), { event_name: event }))

/** Every `&& <falsy> ||` in the text, which can never give its middle value. */
const deadTernaries = (text) => text.match(/&&\s*(?:0|false|null|'')\s*\|\|/g) ?? []

describe('the `spell` job checkout', () => {
    const depth = spellDepth(chainText())

    it('fetches the full history on a pull request, so the base branch is there', () => {
        assert.equal(evaluate(depth, 'pull_request'), '0')
        assert.equal(evaluate(depth, 'pull_request_target'), '0')
    })

    it('stays shallow on any other event', () => {
        for (const event of ['push', 'schedule', 'workflow_dispatch']) assert.equal(evaluate(depth, event), '1')
    })

    it('is read by an evaluation that shows the unquoted form failing', () => {
        assert.equal(evaluate("startsWith(github.event_name, 'pull_request') && 0 || 1", 'pull_request'), '1')
    })
})

describe('the workflow and action files', () => {
    const files = readdirSync(GITHUB, { recursive: true }).map(String).filter((file) => /\.ya?ml$/.test(file))

    it('hold no `&& <falsy> ||`, whose middle value is never used', () => {
        assert.ok(files.some((file) => /^workflows[\\/]ci\.yml$/.test(file)), 'the listing reaches ci.yml')
        for (const file of files) assert.deepEqual(deadTernaries(readFileSync(join(GITHUB, file), 'utf8')), [], file)
    })

    it('are searched by a pattern that finds the shape', () => {
        assert.equal(deadTernaries("a && 0 || 1, b && '' || 'x', c && false || true").length, 3)
        assert.equal(deadTernaries("a && '0' || '1', b && 'x' || ''").length, 0)
    })
})
