// Run with `node --test scripts/*.test.mjs`. Runs the bash of the published `guard` job's step "Fail on a tracked
// secret or personal-data file" in fixture repositories, as GitHub runs a `bash` step
// (`bash --noprofile --norc -eo pipefail`), so a tracked path in a different letter case from a built-in or a
// `guard-patterns` pattern must fail (UAMS-Web/uams-ci-workflows#179, UAMS-Web/uams-claude-skills#1225), with a clean
// control and the lower-case spelling beside it.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { chainText } from './workflow-text.mjs'

const STEP = 'Fail on a tracked secret or personal-data file'

/** The `run:` block of the named step, dedented, read from the chain text by indentation rather than a YAML parser. */
function runOf(text, name) {
    const lines = text.split('\n')
    const at = lines.findIndex((l) => l.trim() === `- name: ${name}`)
    assert.notEqual(at, -1, `no step named ${name}`)
    const stepIndent = lines[at].search(/\S/)
    const runAt = lines.findIndex((l, i) => i > at && /^\s*run: \|\s*$/.test(l))
    assert.notEqual(runAt, -1, `step ${name} has no run block`)
    const body = []
    const bodyIndent = lines[runAt].search(/\S/) + 2
    for (let i = runAt + 1; i < lines.length; i++) {
        const l = lines[i]
        if (l.trim() !== '' && l.search(/\S/) < bodyIndent) break
        body.push(l.slice(bodyIndent))
    }
    assert.ok(lines[runAt].search(/\S/) > stepIndent, 'the run block belongs to the step')
    return body.join('\n')
}

const script = runOf(chainText(), STEP)

const scratch = mkdtempSync(join(tmpdir(), 'guard-job-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

let n = 0
/** A git repository tracking `files` (path to content). */
function fixture(files) {
    const dir = join(scratch, `f${n++}`)
    mkdirSync(dir)
    for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true })
        writeFileSync(join(dir, path), content)
    }
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0)
    assert.equal(spawnSync('git', ['add', '-A'], { cwd: dir }).status, 0)
    return dir
}

function guard(files, extra = '', exclude = '') {
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
        cwd: fixture(files),
        env: { ...process.env, EXTRA: extra, EXCLUDE: exclude },
        encoding: 'utf8',
    })
    assert.equal(r.error, undefined, `bash did not run: ${r.error}`)
    return r
}

describe('the published guard job matches tracked paths in any letter case (#179)', () => {
    it('passes a repository with nothing that looks like a secret', () => {
        const r = guard({ 'plugin.php': '<?php\n' })
        assert.equal(r.status, 0, r.stdout + r.stderr)
        assert.match(r.stdout, /No tracked path matches\./)
    })

    it('fails the lower-case spelling of each built-in pattern', () => {
        for (const name of ['export.csv', 'dump.sql', '.env', 'sub/wp-config.php', 'cert.pem']) {
            const r = guard({ [name]: 'x\n' })
            assert.equal(r.status, 1, `${name}: ${r.stdout}${r.stderr}`)
            assert.ok(r.stdout.split('\n').includes(name), name)
        }
    })

    it('fails the same names in upper or mixed case', () => {
        for (const name of ['export.CSV', 'dump.SQL', '.ENV', 'sub/WP-Config.php', 'cert.PEM', 'data.XlSx']) {
            const r = guard({ [name]: 'x\n' })
            assert.equal(r.status, 1, `${name}: ${r.stdout}${r.stderr}`)
            assert.ok(r.stdout.split('\n').includes(name), name)
        }
    })

    it('matches a guard-patterns entry in any letter case', () => {
        const r = guard({ 'Secrets.P12': 'x\n' }, '\\.p12$')
        assert.equal(r.status, 1, r.stdout + r.stderr)
        assert.ok(r.stdout.split('\n').includes('Secrets.P12'))
    })

    it('still passes a tracked .env.example', () => {
        for (const name of ['.env.example', 'app/.env.example']) {
            const r = guard({ [name]: 'KEY=\n', 'plugin.php': '<?php\n' })
            assert.equal(r.status, 0, `${name}: ${r.stdout}${r.stderr}`)
        }
    })

    it('skips an upper-case file only when guard-exclude names it exactly', () => {
        const files = { 'tests/Fixtures/Data.CSV': 'x\n', 'tests/Fixtures/Other.CSV': 'x\n' }
        const named = guard(files, '', 'tests/Fixtures/Data.CSV')
        assert.equal(named.status, 1, named.stdout + named.stderr)
        assert.match(named.stdout, /^Skipped \(named in guard-exclude\): tests\/Fixtures\/Data\.CSV$/m)
        assert.ok(named.stdout.split('\n').includes('tests/Fixtures/Other.CSV'))
        const both = guard(files, '', 'tests/Fixtures/Data.CSV tests/Fixtures/Other.CSV')
        assert.equal(both.status, 0, both.stdout + both.stderr)
    })
})
