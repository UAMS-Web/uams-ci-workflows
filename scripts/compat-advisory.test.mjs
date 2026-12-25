// Run with `node --test scripts/*.test.mjs`. Covers the `compatibility-highest-advisory` input of UAMS-Web/uams-ci-workflows#229
// and #233 from the workflow's own text. A job with `continue-on-error` reads `success` to the `result` job and to a calling
// workflow's job, so the input sets that on the `compatibility-highest` job and the `result` step needs no special case; a
// final step warns with the resolved `statamic/cms` when the job failed under the input. The platform's own reading of
// `continue-on-error` is not run here: a caller's run is where it is shown.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { chainResult, declaredInputs, defaultInputs, stepOf } from './chain-result.mjs'
import { jobBlocks } from './php-pin.mjs'
import { chainText } from './workflow-text.mjs'

const text = chainText()
const defaults = defaultInputs(text)
const job = jobBlocks(text)['compatibility-highest'].replace(/\r\n/g, '\n')
const report = stepOf(text, 'compatibility-highest', 'Report the advisory failure')

const scratch = mkdtempSync(join(tmpdir(), 'compat-advisory-'))
after(() => rmSync(scratch, { recursive: true, force: true }))
let n = 0

// A native Windows jq prints CRLF, which the `result` step keeps on every result word, so that step reads no job as
// `success` there. A Linux runner is unaffected.
const jqProbe = spawnSync('bash', ['-c', "echo '{\"a\":\"x\"}' | jq -r .a"], { encoding: 'utf8' })
const jqSkip = jqProbe.error !== undefined || jqProbe.status !== 0 || jqProbe.stdout.includes('\r')
    ? 'jq prints CRLF (or is missing) on this machine; the result step is run on a Linux runner'
    : false

/** Run the warning step with a stand-in `composer` whose `show` prints `showOutput` and exits `showStatus`. */
function runReport(showOutput, showStatus) {
    const dir = join(scratch, `stub-${n++}`)
    mkdirSync(dir)
    writeFileSync(join(dir, 'composer'), `#!/usr/bin/env bash\n[ "$1" = show ] || exit 9\nprintf '%s' "$SHOW_OUTPUT"\nexit ${showStatus}\n`)
    chmodSync(join(dir, 'composer'), 0o755)
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', `PATH="$(cd "$STUB" && pwd):$PATH"\n${report.run}`], {
        env: { ...process.env, STUB: dir.replaceAll('\\', '/'), SHOW_OUTPUT: showOutput },
        encoding: 'utf8',
    })
    assert.equal(r.error, undefined, `bash did not run: ${r.error}`)
    return r
}

describe('the compatibility-highest-advisory input', () => {
    it('is a boolean that defaults to false, beside compatibility-highest', () => {
        assert.equal(declaredInputs(text)['compatibility-highest-advisory'].type, 'boolean')
        assert.equal(defaults['compatibility-highest-advisory'], false)
        assert.equal(defaults['compatibility-highest'], false)
    })

    it('sets continue-on-error on the job from the input alone, and keeps the job gated on compatibility-highest', () => {
        assert.match(job, /^ {4}if: inputs\.compatibility-highest$/m)
        assert.match(job, /^ {4}continue-on-error: \$\{\{ inputs\.compatibility-highest-advisory \}\}$/m)
    })

    it('control: no other job takes continue-on-error from this input', () => {
        const holders = Object.entries(jobBlocks(text)).filter(([, b]) => /continue-on-error: .*compatibility-highest-advisory/.test(b))
        assert.deepEqual(holders.map(([id]) => id), ['compatibility-highest'])
    })

    it('ends the job with a warning step that runs only on failure under the input', () => {
        const names = [...job.matchAll(/^ {6}- (?:name: (.+)|run: .+|uses: .+)$/gm)].map((m) => m[1] ?? '')
        assert.equal(names.at(-1), 'Report the advisory failure')
        assert.match(job, /^ {8}if: \$\{\{ failure\(\) && inputs\.compatibility-highest-advisory \}\}$/m)
    })

    it('warns with the resolved statamic/cms version', () => {
        const r = runReport('name     : statamic/cms\nversions : * v6.3.1\n', 0)
        assert.equal(r.status, 0, r.stdout + r.stderr)
        assert.match(r.stdout, /::warning::compatibility-highest failed against statamic\/cms \(versions : \* v6\.3\.1\); it is advisory/)
    })

    it('control: with no resolved version the warning says so instead of printing nothing', () => {
        const r = runReport('', 1)
        assert.equal(r.status, 0, r.stdout + r.stderr)
        assert.match(r.stdout, /::warning::compatibility-highest failed against statamic\/cms \(versions : unresolved\)/)
    })

    it('leaves the result step without a special case: a failure still fails it, and a job that read success passes', { skip: jqSkip }, () => {
        const on = { ...defaults, 'compatibility-highest': true, 'compatibility-highest-advisory': true }
        assert.equal(chainResult(text, { 'compatibility-highest': 'failure' }, on).status, 1)
        assert.equal(chainResult(text, { 'compatibility-highest': 'success' }, on).status, 0)
        assert.equal(chainResult(text, { 'compatibility-highest': 'skipped' }, defaults).status, 0)
        assert.equal(chainResult(text, { 'compatibility-highest': 'cancelled' }, on).status, 1)
    })

    it('counts every other job as before: a failing pest job still turns the chain red', { skip: jqSkip }, () => {
        const on = { ...defaults, 'compatibility-highest': true, 'compatibility-highest-advisory': true }
        const r = chainResult(text, { pest: 'failure' }, on)
        assert.equal(r.status, 1, r.stdout + r.stderr)
        assert.match(r.stdout, /::error::pest reported failure/)
    })
})
