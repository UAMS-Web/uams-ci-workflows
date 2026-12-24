// The `extensions` input of ci.yml (UAMS-Web/uams-ci-workflows#206) is proved on Windows by .github/workflows/php-extensions.yml,
// which runs the same setup-php step against a fixture that requires ext-gd and ext-zip. These tests keep that step and the
// chain's from drifting apart, and show each check failing when it should.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (path) => readFileSync(join(ROOT, path), 'utf8').replace(/\r\n/g, '\n')
const chain = read('.github/workflows/ci.yml')
const proof = read('.github/workflows/php-extensions.yml')

const STEP = 'Install the declared PHP extensions'
// The lines the proof step must share with the chain's step: the action, the failure mode and the coverage driver.
const SHARED = ['uses: shivammathur/setup-php@v2', "fail-fast: 'true'", 'coverage: none']

/** The text of each step with this name: from its `- name:` line to the next line at the step's own indent or less. */
function steps(text, name) {
    const lines = text.split('\n')
    const out = []
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/^(\s*)- name: (.*)$/)
        if (!m || m[2] !== name) continue
        let j = i + 1
        while (j < lines.length && (lines[j].trim() === '' || lines[j].search(/\S/) > m[1].length)) j++
        out.push(lines.slice(i, j).join('\n'))
    }
    return out
}

/** The shared lines the proof's step lacks, read off the chain's step. */
const drift = (proofText, chainText) => {
    const [theirs] = steps(proofText, STEP)
    const [ours] = steps(chainText, STEP)
    if (!theirs || !ours) return ['a step is missing']
    return SHARED.filter((line) => !theirs.includes(line) || !ours.includes(line))
}

describe('the Windows proof of the extensions input (#206)', () => {
    it('runs the step the chain runs', () => {
        assert.deepEqual(drift(proof, chain), [])
    })

    it('control: the chain carries the step in the eleven jobs that run the setup action', () => {
        assert.equal(steps(chain, STEP).length, 11)
    })

    it('control: a proof step with the failure mode removed is reported', () => {
        assert.deepEqual(drift(proof.replace("fail-fast: 'true'", 'x: y'), chain), ["fail-fast: 'true'"])
    })

    it('control: a chain step with the coverage driver changed is reported', () => {
        assert.deepEqual(drift(proof, chain.replaceAll('coverage: none', 'coverage: pcov')), ['coverage: none'])
    })

    it('runs on windows-latest with a control leg that declares nothing and a leg that declares both extensions', () => {
        assert.match(proof, /runs-on: windows-latest/)
        assert.match(proof, /leg: \[control, declared\]/)
        assert.match(proof, /matrix\.leg == 'declared' && 'gd, zip' \|\| ''/)
    })

    it('reads a fixture that requires both extensions', () => {
        const fixture = JSON.parse(read('scripts/fixtures/php-extensions/composer.json'))
        assert.deepEqual(Object.keys(fixture.require).filter((k) => k.startsWith('ext-')).sort(), ['ext-gd', 'ext-zip'])
    })
})
