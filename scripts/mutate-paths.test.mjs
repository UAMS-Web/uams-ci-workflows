// Run with `node --test scripts/*.test.mjs`. Covers UAMS-Web/uams-ci-workflows#280: the `mutate` job fails when an entry
// of `mutate-paths` matches no tracked PHP file. The step's own shell is run in a scratch repository.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { runStep, stepOf } from './chain-result.mjs'
import { jobBlocks } from './php-pin.mjs'
import { chainText } from './workflow-text.mjs'

const NAME = 'Check that each mutation path matches a PHP file'
const text = chainText()
const step = stepOf(text, 'mutate', NAME)
let dir

before(() => {
    dir = mkdtempSync(join(tmpdir(), 'mutate-paths-'))
    for (const d of ['src/Deep', 'docs']) mkdirSync(join(dir, d), { recursive: true })
    for (const f of ['plugin.php', 'src/Deep/A.php', 'src/notes.md', 'docs/guide.md']) writeFileSync(join(dir, f), '')
    execFileSync('git', ['init', '-q'], { cwd: dir })
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
    mkdirSync(join(dir, 'local'))
    writeFileSync(join(dir, 'local', 'Untracked.php'), '')
})
after(() => rmSync(dir, { recursive: true, force: true }))

const check = (paths) => runStep(step.run, { MUTATE_PATHS: paths }, dir)

test('a path, a file and a pattern that match a tracked PHP file pass, and so does an exclusion that matches nothing', () => {
    for (const paths of ['src', 'src plugin.php', '*.php', 'src/*', 'src :(exclude)src/Gone.php', 'src :!lib', 'src :^lib']) {
        const r = check(paths)
        assert.equal(r.status, 0, `${paths}: ${r.stdout}${r.stderr}`)
    }
})

test('an entry that matches no tracked PHP file fails and is named, whatever the others match', () => {
    for (const [paths, named] of [['scr', 'scr'], ['src includes', 'includes'], ['src docs', 'docs'], ['src src/Gone.php', 'src/Gone.php'], ['src local', 'local']]) {
        const r = check(paths)
        assert.equal(r.status, 1, paths)
        assert.deepEqual(r.stdout.match(/::error::.*/g), [`::error::mutate-paths names ${named}, which matches no tracked PHP file, so nothing under it is ever mutated`])
    }
})

test('the step reads the input on every event, before the files are selected', () => {
    const job = jobBlocks(text).mutate
    assert.equal(step.env.MUTATE_PATHS, '${{ inputs.mutate-paths }}')
    const at = job.indexOf(`- name: ${NAME}`)
    assert.doesNotMatch(job.slice(at, job.indexOf('run: |', at)), /^ {8}if:/m)
    assert.ok(job.indexOf('uses: actions/checkout@') < at && at < job.indexOf('- name: Select the files to mutate'))
    // The job's clock starts first, so the time of this step counts against the job limit.
    assert.ok(job.indexOf('- name: Record when the job started') < at);
})
