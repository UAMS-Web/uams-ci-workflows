// Run with `node --test scripts/*.test.mjs`. Covers UAMS-Web/uams-ci-workflows#283: YAML starts a comment at a number sign
// after a space, so a plain description that holds one loses the rest of its text without an error.

import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const github = fileURLToPath(new URL('../.github/', import.meta.url))
const files = [
    ...readdirSync(join(github, 'workflows')).filter((name) => name.endsWith('.yml')).map((name) => join('workflows', name)),
    ...readdirSync(join(github, 'actions')).map((name) => join('actions', name, 'action.yml')),
]
const PLAIN = /^ +description: +[^'"|>\s].*$/
const cutOff = (line) => PLAIN.test(line) && / #/.test(line)

test('no plain description of an input holds a number sign after a space', () => {
    let read = 0
    for (const file of files) {
        for (const [i, line] of readFileSync(join(github, file), 'utf8').split(/\r?\n/).entries()) {
            if (PLAIN.test(line)) read += 1
            assert.ok(!cutOff(line), `${file}:${i + 1} is cut off at its number sign`)
        }
    }
    assert.ok(read >= 77, `read ${read} descriptions`)
})

test('the check tells a cut-off description from a whole one', () => {
    assert.ok(cutOff('        description: Runs the job (decided on #865). More.'))
    assert.ok(!cutOff('        description: Runs the job (UAMS-Web/uams-claude-skills#865). More.'))
    assert.ok(!cutOff("        description: 'Runs the job (decided on #865). More.'"))
})
