// Run with `node --test scripts/*.test.mjs`. Covers the `tracked-files` job of UAMS-Web/uams-ci-workflows#273 by reading
// the workflow's own text: the checks that four jobs ran are steps of one always-on job, each step runs whether or not
// an earlier one failed, and the `result` job waits for the job. The last step's shell is run, since it is what tells a
// caller that a leg input names a job that is gone. The scripts' own behavior is tested in
// UAMS-Web/uams-claude-skills, where they live.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { chainResult, declaredInputs, defaultInputs, runStep, stepOf } from './chain-result.mjs'
import { jobBlocks } from './php-pin.mjs'
import { chainText } from './workflow-text.mjs'

const text = chainText()
const job = jobBlocks(text)['tracked-files']
const OLD_IDS = ['synced-files', 'no-emoji', 'no-em-dashes', 'aggregate-needs']
const RUNS_AFTER_A_FAILURE = "${{ !cancelled() && steps.node.outcome == 'success' }}"
const CHECKS = {
    'Synced files (no hand-edited rules or skills)': 'synced-files/scripts/check-synced-files.mjs',
    'Workflow copies': 'synced-files/scripts/check-workflow-copies.mjs',
    'Registered patches': 'upstream-patch-lifecycle/scripts/check-registered-patches.mjs',
    'No emoji in durable records': 'writing-comments/scripts/check-no-emoji.mjs',
    'No em dashes in durable records': 'writing-comments/scripts/check-no-em-dashes.mjs',
    'Aggregate needs': 'code-quality/scripts/check-aggregate-needs.mjs',
}
const LEGS = 'No leg input names a job this one replaced'
const steps = job.split(/^ {6}- /m).slice(1)
const stepText = (name) => steps.find((s) => s.startsWith(`name: ${name}\n`))

describe('the tracked-files job', () => {
    it('replaces the four jobs, and nothing still needs one of them', () => {
        for (const id of OLD_IDS) {
            assert.equal(jobBlocks(text)[id], undefined, id)
            assert.doesNotMatch(text, new RegExp(`^ {4}needs: \\[[^\\]]*\\b${id}\\b`, 'm'), id)
        }
    })

    it('runs each check as a step of its own name, whether or not an earlier one failed', () => {
        for (const [name, script] of Object.entries(CHECKS)) {
            const step = stepText(name)
            assert.ok(step, `no step named ${name}`)
            assert.ok(step.includes(`.claude/skills/${script}`), name)
            assert.ok(step.includes(`\n        if: ${RUNS_AFTER_A_FAILURE}\n`), `${name} stops at an earlier failure`)
            assert.doesNotMatch(step, /continue-on-error/, name)
        }
        assert.match(job, /- uses: actions\/setup-node@v7\n {8}id: node\n/)
    })

    it('has no step beyond the checkout, Node, the checks and the leg input step', () => {
        const named = steps.filter((s) => s.startsWith('name: ')).map((s) => s.slice(6, s.indexOf('\n')))
        assert.deepEqual(named, [...Object.keys(CHECKS), LEGS])
        assert.equal(steps.length, named.length + 2)
    })

    it('is always on, and the result job fails on its failure or its skip', () => {
        assert.doesNotMatch(job, /^ {4}if:/m)
        assert.ok(!Object.hasOwn(declaredInputs(text), 'tracked-files'))
        const defaults = defaultInputs(text)
        assert.equal(chainResult(text, {}, defaults).status, 0)
        for (const result of ['failure', 'skipped', 'cancelled']) {
            const r = chainResult(text, { 'tracked-files': result }, defaults)
            assert.equal(r.status, 1, result)
            assert.match(r.stdout, new RegExp(`::error::tracked-files reported ${result}`))
        }
    })

    it('runs on Linux unless a caller lists it in windows-jobs or all-platform-jobs', () => {
        assert.match(job, /# Legs: Linux only\./)
        assert.match(job, /contains\(format\(' \{0\} ', inputs\.all-platform-jobs\), ' tracked-files '\)/)
        assert.match(job, /contains\(format\(' \{0\} ', inputs\.windows-jobs\), ' tracked-files '\)/)
    })
})

describe('a leg input that names a job this one replaced', () => {
    const step = stepOf(text, 'tracked-files', LEGS)
    const legs = (value) => runStep(step.run, { LEGS: value })

    it('reads both leg inputs', () => {
        assert.equal(step.env.LEGS, '${{ inputs.all-platform-jobs }} ${{ inputs.windows-jobs }}')
    })

    it('fails, naming each old id and the new one', () => {
        for (const id of OLD_IDS) {
            const r = legs(`pest ${id}`)
            assert.equal(r.status, 1, id)
            assert.ok(r.stdout.includes(`names ${id}, which is now a step of the tracked-files job`), r.stdout)
        }
        assert.equal((legs('Synced-Files no-emoji').stdout.match(/::error::/g) ?? []).length, 2)
    })

    it('passes with no leg input, with the new id, and with an id that only contains an old one', () => {
        for (const value of [' ', 'pest tracked-files', 'my-no-emoji-job']) assert.equal(legs(value).status, 0, value)
    })
})
