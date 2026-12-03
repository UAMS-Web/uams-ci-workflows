// Run with `node --test scripts/*.test.mjs`. Guards the class of #110 (UAMS-Web/uams-ci-workflows#112): no live
// workflow or action step pipes into a quiet `grep`, because under `pipefail` the writer upstream can fail once
// `grep -q` has closed the pipe, and the step then reports a match as a failure. The fixtures are the control: the
// check must flag a known pipe in every spelling, and must pass text that reads the same input without a pipe.
// `scripts/fixtures/runner-legs/` records published releases and is not read here.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isQuietOption, quietGrepCall, quietGrepPipes } from './quiet-grep.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Every workflow under `.github/workflows/` and every action's `action.yml` under `.github/actions/`. */
function liveFiles() {
    const workflows = join(root, '.github', 'workflows')
    const actions = join(root, '.github', 'actions')
    return [
        ...readdirSync(workflows).filter((f) => /\.ya?ml$/.test(f)).map((f) => join(workflows, f)),
        ...readdirSync(actions, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .flatMap((d) => ['action.yml', 'action.yaml'].map((f) => join(actions, d.name, f)))
            .filter((p) => { try { readFileSync(p); return true } catch { return false } }),
    ]
}

test('the quiet spellings are recognized, and the loud ones are not', () => {
    for (const token of ['-q', '-Eq', '-qE', '-qF', '-qix', '-iqx', '--quiet', '--silent']) assert.equal(isQuietOption(token), true, token)
    for (const token of ['-E', '-i', '-x', '-F', '-c', '-s', '--count', '-e']) assert.equal(isQuietOption(token), false, token)
})

test('an option argument is not read as an option, and the pattern ends the options', () => {
    assert.equal(quietGrepCall(" -e '-q' file"), false)
    assert.equal(quietGrepCall(" -m 1 -q x"), true)
    assert.equal(quietGrepCall(" 'pattern' -q"), false)
    assert.equal(quietGrepCall(' -- -q'), false)
})

test('a known pipe into a quiet grep is flagged in every spelling (the positive control)', () => {
    const fixture = [
        "          php -m | tr -d '\\015' | grep -qix pcov || exit 1",
        "          sed 's/x//' mutate.log | grep -Eq '0 Mutations' && echo yes",
        "          printf '%s\\n' \"$out\" | grep -qE '^# skipped 0$'",
        '          cat a |grep -qF b',
        '          cmd |& grep --quiet c',
        '          cmd | grep --silent d',
        '          cmd | grep -E x | grep -q y',
        '          if [ -n "$x" ] && sed s/a/b/ log \\',
        "            | grep -Eq 'joined across a continuation'; then :; fi",
    ].join('\n')
    const found = quietGrepPipes(fixture)
    assert.deepEqual(found.map((f) => f.line), [1, 2, 3, 4, 5, 6, 7, 8])
})

test('text that reads the same input without a pipe into a quiet grep passes (the negative control)', () => {
    const fixture = [
        "          php -m | tr -d '\\015' | grep -ix pcov >/dev/null || exit 1",
        "          grep -Eq '0 Mutations' <<< \"$(sed 's/x//' mutate.log)\"",
        "          grep -qE '^# skipped 0$' <<< \"$out\"",
        "          grep -qF 'Running as multisite' suite.log",
        '          test -f a || grep -q b c',
        '          cmd | grep -E x | tee out',
    ].join('\n')
    assert.deepEqual(quietGrepPipes(fixture), [])
})

test('no live workflow or action step pipes into a quiet grep', () => {
    const files = liveFiles()
    assert.ok(files.length >= 8, `read ${files.length} files`)
    const found = files.flatMap((file) => quietGrepPipes(readFileSync(file, 'utf8')).map((f) => `${file.slice(root.length + 1)}:${f.line}: ${f.text}`))
    assert.deepEqual(found, [])
})
