// Run with `node --test scripts/*.test.mjs`. Covers the `tracked-files` job of UAMS-Web/uams-ci-workflows#273 by reading
// the workflow's own text: the checks that four jobs ran are steps of one always-on job, each step runs whether or not
// an earlier one failed, and the `result` job waits for the job. The last step's shell is run, since it is what tells a
// caller that a leg input names a job that is gone or never was (#280). The scripts' own behavior is tested in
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
const LEGS = 'Every name in a leg input is a job'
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

describe('a leg input that names no job', () => {
    const step = stepOf(text, 'tracked-files', LEGS)
    const legs = (value) => runStep(step.run, { LEGS: value, JOBS: step.env.JOBS })

    it('knows every job that reads the leg inputs, and no other', () => {
        const reads = Object.entries(jobBlocks(text))
            .filter(([id, block]) => block.includes(`contains(format(' {0} ', inputs.windows-jobs), ' ${id} ')`))
            .map(([id]) => id)
        assert.ok(reads.length >= 20, `found ${reads.length} jobs`)
        assert.deepEqual(step.env.JOBS.split(' ').sort(), reads.sort())
    })

    it('uses no form macOS bash 3.2 lacks, since a caller can name tracked-files for a macOS leg', () => {
        assert.doesNotMatch(step.run.replace(/^\s*#.*$/gm, ''), /\$\{\w+(,,|\^\^)|mapfile|readarray|declare -A/)
    })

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

    it('fails on an id no job has, and on a separator that is not a space', () => {
        for (const [value, named] of [['pests', 'pests'], ['pest my-no-emoji-job', 'my-no-emoji-job'], ['mutate', 'mutate'], ['pest,vitest', 'pest\\,vitest'], ['pest\nvitest', "$'pest\\nvitest'"], ['*', '\\*']]) {
            const r = legs(value)
            assert.equal(r.status, 1, value)
            assert.ok(r.stdout.includes(`names ${named}, which is no job that reads them`), r.stdout)
        }
    })

    it('passes with no leg input, with ids in any case, and with more than one space', () => {
        for (const value of [' ', 'pest tracked-files', 'Pest  mutate-ignore ']) assert.equal(legs(value).status, 0, value)
    })
})
