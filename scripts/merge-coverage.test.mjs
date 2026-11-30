// Runs `.github/actions/merge-coverage/merge-coverage.php` over reports built by
// `scripts/fixtures/merge-coverage/build-reports.php` (UAMS-Web/uams-ci-workflows#82).
//
// The script needs phpunit/php-code-coverage 14, which this repository does not install. The test runs when
// MERGE_COVERAGE_AUTOLOAD names a vendor/autoload.php that provides it, as the `merge-coverage` job of
// `.github/workflows/script-tests.yml` arranges, and is skipped otherwise.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const autoload = process.env.MERGE_COVERAGE_AUTOLOAD
const skip = autoload && existsSync(autoload) ? false : 'MERGE_COVERAGE_AUTOLOAD does not name a vendor/autoload.php with php-code-coverage 14'

const merge = '.github/actions/merge-coverage/merge-coverage.php'
const build = 'scripts/fixtures/merge-coverage/build-reports.php'

function php(args) {
    // On Windows `php` can be a `.bat` shim, which only a shell resolves, so each argument is quoted for it.
    const options = { encoding: 'utf8', env: { ...process.env, MERGE_COVERAGE_AUTOLOAD: autoload } }
    const r = process.platform === 'win32'
        ? spawnSync(['php', '-d', 'memory_limit=-1', ...args].map((a) => `"${a}"`).join(' '), { ...options, shell: true })
        : spawnSync('php', ['-d', 'memory_limit=-1', ...args], options)
    return { status: r.status, out: r.stdout, err: r.stderr }
}

function workspace() {
    return mkdtempSync(join(tmpdir(), 'merge-coverage-'))
}

test('two reports merge into one that holds every test of both', { skip }, () => {
    const dir = workspace()
    try {
        assert.equal(php([build, dir, 'parallel=A,B,C', 'serial=D,E']).status, 0)
        const r = php([merge, join(dir, 'merged.php'), join(dir, 'parallel.php'), join(dir, 'serial.php')])
        assert.equal(r.status, 0, r.err)
        assert.match(r.out, /parallel\.php: 3 test\(s\)/)
        assert.match(r.out, /serial\.php: 2 test\(s\)/)
        assert.match(r.out, /merged\.php: 5 test\(s\)/)
        assert.match(readFileSync(join(dir, 'merged.php'), 'utf8'), /^<\?php \/\/ phpunit\/php-code-coverage serialization format \d+\r?\n/)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test('a merged report merges again, so the output is a report like the inputs', { skip }, () => {
    const dir = workspace()
    try {
        php([build, dir, 'one=A,B', 'two=C', 'three=D'])
        assert.equal(php([merge, join(dir, 'ab-c.php'), join(dir, 'one.php'), join(dir, 'two.php')]).status, 0)
        const r = php([merge, join(dir, 'all.php'), join(dir, 'ab-c.php'), join(dir, 'three.php')])
        assert.equal(r.status, 0, r.err)
        assert.match(r.out, /all\.php: 4 test\(s\)/)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test('a test that appears in two reports fails the merge and names both counts', { skip }, () => {
    const dir = workspace()
    try {
        php([build, dir, 'one=A,B', 'two=B,C'])
        const r = php([merge, join(dir, 'merged.php'), join(dir, 'one.php'), join(dir, 'two.php')])
        assert.equal(r.status, 1)
        assert.match(r.err, /merged report holds 3 test\(s\), but the reports held 4 together/)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test('a missing report fails the merge and names its path', { skip }, () => {
    const dir = workspace()
    try {
        php([build, dir, 'one=A'])
        const missing = join(dir, 'absent.php')
        const r = php([merge, join(dir, 'merged.php'), join(dir, 'one.php'), missing])
        assert.equal(r.status, 1)
        assert.ok(r.err.includes(missing), r.err)
        assert.ok(!existsSync(join(dir, 'merged.php')), 'no merged report is left behind')
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test('an empty report and one that is not a coverage report fail the merge and name their paths', { skip }, () => {
    const dir = workspace()
    try {
        php([build, dir, 'one=A'])
        const empty = join(dir, 'empty.php')
        const junk = join(dir, 'junk.php')
        writeFileSync(empty, '')
        writeFileSync(junk, '<?php return 1;')
        for (const bad of [empty, junk]) {
            const r = php([merge, join(dir, 'merged.php'), join(dir, 'one.php'), bad])
            assert.equal(r.status, 1, bad)
            assert.ok(r.err.includes(bad), r.err)
        }
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test('the script refuses fewer than two arguments', { skip }, () => {
    const r = php([merge, 'only-an-output.php'])
    assert.equal(r.status, 1)
    assert.match(r.err, /Usage/)
})
