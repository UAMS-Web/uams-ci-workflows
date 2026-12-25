// Run with `node --test scripts/*.test.mjs`. Covers the `compatibility-highest-advisory` input of UAMS-Web/uams-ci-workflows#229
// by running the workflow's own `result` step, with its `ADVISORY` expression evaluated against the inputs, as GitHub runs a
// `bash` step: a failing `compatibility-highest` leg turns the chain red unless both the job's input and the advisory input are on.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'
import { chainResult, declaredInputs, defaultInputs } from './chain-result.mjs'
import { chainText } from './workflow-text.mjs'

const text = chainText()
const defaults = defaultInputs(text)
const ON = { ...defaults, 'compatibility-highest': true }

// A native Windows jq prints CRLF, which the `result` step keeps on every result word, so that step reads no job as
// `success` there. A Linux runner is unaffected.
const jqProbe = spawnSync('bash', ['-c', "echo '{\"a\":\"x\"}' | jq -r .a"], { encoding: 'utf8' })
const jqSkip = jqProbe.error !== undefined || jqProbe.status !== 0 || jqProbe.stdout.includes('\r')
    ? 'jq prints CRLF (or is missing) on this machine; the result step is run on a Linux runner'
    : false

describe('the compatibility-highest-advisory input', () => {
    it('is a boolean that defaults to false, beside compatibility-highest', () => {
        const declared = declaredInputs(text)
        assert.equal(declared['compatibility-highest-advisory'].type, 'boolean')
        assert.equal(defaults['compatibility-highest-advisory'], false)
        assert.equal(defaults['compatibility-highest'], false)
    })

    it('control: the evaluator gives ADVISORY a different value once both inputs are on', { skip: jqSkip }, () => {
        assert.equal(chainResult(text, {}, ON).env.ADVISORY, '')
        assert.equal(chainResult(text, {}, { ...ON, 'compatibility-highest-advisory': true }).env.ADVISORY, 'compatibility-highest ')
        assert.equal(chainResult(text, {}, { ...defaults, 'compatibility-highest-advisory': true }).env.ADVISORY, '')
    })

    it('leaves the chain unchanged when the input is unset: a failing leg is red', { skip: jqSkip }, () => {
        const r = chainResult(text, { 'compatibility-highest': 'failure' }, ON)
        assert.equal(r.status, 1, r.stdout + r.stderr)
        assert.match(r.stdout, /::error::compatibility-highest reported failure/)
    })

    it('reports a failing leg as a warning and leaves the chain green when both inputs are on', { skip: jqSkip }, () => {
        const r = chainResult(text, { 'compatibility-highest': 'failure' }, { ...ON, 'compatibility-highest-advisory': true })
        assert.equal(r.status, 0, r.stdout + r.stderr)
        assert.match(r.stdout, /::warning::compatibility-highest reported failure; it is advisory/)
        assert.doesNotMatch(r.stdout, /::error::/)
    })

    it('still fails a skipped or cancelled leg, and passes a passing one', { skip: jqSkip }, () => {
        const on = { ...ON, 'compatibility-highest-advisory': true }
        for (const result of ['skipped', 'cancelled']) assert.equal(chainResult(text, { 'compatibility-highest': result }, on).status, 1, result)
        assert.equal(chainResult(text, { 'compatibility-highest': 'success' }, on).status, 0)
        assert.equal(chainResult(text, { 'compatibility-highest': 'skipped' }, defaults).status, 0)
    })

    it('does not excuse any other job: a failing pest job is still red', { skip: jqSkip }, () => {
        const r = chainResult(text, { 'compatibility-highest': 'failure', pest: 'failure' }, { ...ON, 'compatibility-highest-advisory': true })
        assert.equal(r.status, 1, r.stdout + r.stderr)
        assert.match(r.stdout, /::error::pest reported failure/)
        assert.doesNotMatch(r.stdout, /::error::compatibility-highest/)
    })
})
