// Run with `node --test scripts/*.test.mjs`. Covers what the `mutate` job shows and checks about its own run
// (UAMS-Web/uams-ci-workflows#91): the job name states its mode, the Pest versions are printed, the working tree is
// recorded before the run and compared after it, the checker's second list of mutants is left out, and the leg report
// prints both durations and their ratio. Each step is extracted from `.github/workflows/ci.yml` and executed under
// `bash -eo pipefail`, with stubs for `php` and `composer`, over the logs and trees below.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const ciText = readFileSync(join(here, '..', '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n')

// The `run: |` script of a step of the `mutate` job, with the 10-space indent removed, or null.
function stepScript(name) {
    const lines = ciText.split('\n')
    const start = lines.findIndex((l) => l === '  mutate:')
    const end = lines.findIndex((l, i) => i > start && /^ {2}[A-Za-z0-9_-]+:\s*$/.test(l))
    const job = lines.slice(start, end).join('\n') + '\n'
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const m = job.match(new RegExp(`^ {6}- name: ${escaped}\\n(?: {8}.*\\n)*? {8}run: \\|\\n((?: {10}.*\\n| *\\n)+)`, 'm'))
    return m ? m[1].replace(/^ {10}/gm, '') : null
}

const sh = (p) => p.replace(/\\/g, '/')

// A scratch git repository holding `files`, all committed, with `bin` holding stub commands.
function scratch(files = { 'inc/a.php': '<?php\n' }) {
    // The repository is `root/repo`; the stubs, the runner's temp directory and the step script sit beside it, so they
    // are never paths of the tree under test.
    const root = mkdtempSync(join(tmpdir(), 'mutate-evidence-'))
    const dir = join(root, 'repo')
    mkdirSync(dir)
    const git = (...args) => {
        const r = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: dir, encoding: 'utf8' })
        if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
    }
    git('init', '-q')
    for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(dir, dirname(name)), { recursive: true })
        writeFileSync(join(dir, name), text)
    }
    git('add', '--', ...Object.keys(files))
    git('commit', '-q', '-m', 'fixture')
    mkdirSync(join(root, 'stub'))
    mkdirSync(join(root, 'runner-temp'))
    return dir
}

function stub(dir, name, body) {
    writeFileSync(join(dir, '..', 'stub', name), `#!/usr/bin/env bash\n${body}\n`)
    chmodSync(join(dir, '..', 'stub', name), 0o755)
}

function run(dir, scriptName, env = {}) {
    const script = stepScript(scriptName)
    assert.ok(script !== null, `the \`${scriptName}\` step is in the mutate job`)
    writeFileSync(join(dir, '..', 'step.sh'), script)
    const r = spawnSync('bash', ['-eo', 'pipefail', '../step.sh'], {
        cwd: dir,
        env: { ...process.env, PATH: `${sh(join(dir, '..', 'stub'))}${delimiter}${process.env.PATH}`, RUNNER_TEMP: sh(join(dir, '..', 'runner-temp')), ...env },
        encoding: 'utf8',
    })
    if (r.error) throw r.error
    return r
}

const done = (dir) => rmSync(join(dir, '..'), { recursive: true, force: true })

// ---- the job name

test('the job name says changed files on a pull request and a push, and full pass on every other event', () => {
    const m = ciText.match(/^ {2}mutate:\n {4}name: (.*)$/m)
    assert.ok(m, 'the mutate job has a name')
    const expr = m[1].match(/^Mutation score \(\$\{\{ (.+?) \}\}, with PCOV\) /)
    assert.ok(expr, `the name states the mode: ${m[1]}`)
    const evaluate = (event) => new Function('event', `return (${expr[1].replace(/github\.event_name/g, 'event')})`)(event)
    for (const event of ['pull_request', 'push']) assert.equal(evaluate(event), 'changed files', event)
    for (const event of ['schedule', 'workflow_dispatch', 'pull_request_target', 'merge_group']) assert.equal(evaluate(event), 'full pass', event)
})

// ---- the Pest versions

test('the Pest versions are printed from composer, and a package composer does not know is reported, not failed on', () => {
    const dir = scratch()
    try {
        stub(dir, 'composer', 'case "$3" in pestphp/pest) printf "name     : pestphp/pest\\nversions : * v5.3.7\\n";; pestphp/pest-plugin-mutate) printf "versions : * v5.0.2\\n";; *) exit 1;; esac')
        const r = run(dir, 'Report the Pest versions')
        assert.equal(r.status, 0, r.stderr)
        assert.match(r.stdout, /^pestphp\/pest: v5\.3\.7$/m)
        assert.match(r.stdout, /^pestphp\/pest-plugin-mutate: v5\.0\.2$/m)
        stub(dir, 'composer', 'exit 1')
        const missing = run(dir, 'Report the Pest versions')
        assert.equal(missing.status, 0, missing.stderr)
        assert.match(missing.stdout, /^pestphp\/pest: not installed$/m)
    } finally {
        done(dir)
    }
})

// ---- the working tree

function tree(dir, during, before = () => {}) {
    before()
    const record = run(dir, 'Record the working tree')
    assert.equal(record.status, 0, record.stderr)
    during()
    return run(dir, 'Check the working tree is clean')
}

test('a run that writes only its own log leaves the tree clean', () => {
    const dir = scratch()
    try {
        const r = tree(dir, () => writeFileSync(join(dir, 'mutate.log'), 'log\n'))
        assert.equal(r.status, 0, r.stdout + r.stderr)
        assert.match(r.stdout, /as it was before the run/)
    } finally {
        done(dir)
    }
})

test('a run that modifies a tracked file fails and names it', () => {
    const dir = scratch()
    try {
        const r = tree(dir, () => writeFileSync(join(dir, 'inc/a.php'), '<?php // mutated\n'))
        assert.equal(r.status, 1, r.stdout + r.stderr)
        assert.match(r.stdout, /::error::The mutation run left the working tree changed/)
        assert.match(r.stdout, /^ {2} M inc\/a\.php$/m)
    } finally {
        done(dir)
    }
})

test('a run that adds an untracked file, even in a new directory, fails and names it', () => {
    const dir = scratch()
    try {
        const r = tree(dir, () => {
            mkdirSync(join(dir, '.pest'), { recursive: true })
            writeFileSync(join(dir, '.pest', 'cache.json'), '{}')
        })
        assert.equal(r.status, 1, r.stdout + r.stderr)
        assert.match(r.stdout, /^ {2}\?\? \.pest\/cache\.json$/m)
    } finally {
        done(dir)
    }
})

test('a path that was dirty before the run is warned about and not blamed; a new one beside it still fails, alone', () => {
    const dir = scratch()
    try {
        const earlier = () => writeFileSync(join(dir, 'setup-left-this.txt'), 'x')
        const quiet = tree(dir, () => {}, earlier)
        assert.equal(quiet.status, 0, quiet.stdout + quiet.stderr)
        assert.match(quiet.stdout, /::warning::1 path\(s\) were already modified or untracked before the run/)

        const dirty = tree(dir, () => writeFileSync(join(dir, 'new-from-run.txt'), 'y'), earlier)
        assert.equal(dirty.status, 1, dirty.stdout + dirty.stderr)
        assert.match(dirty.stdout, /new-from-run\.txt/)
        assert.doesNotMatch(dirty.stdout, /setup-left-this\.txt/)
    } finally {
        done(dir)
    }
})

test('with no recorded tree the check says so and does not fail', () => {
    const dir = scratch()
    try {
        const r = run(dir, 'Check the working tree is clean')
        assert.equal(r.status, 0, r.stdout + r.stderr)
        assert.match(r.stdout, /No working tree was recorded/)
    } finally {
        done(dir)
    }
})

// ---- the checker's output

const FAIL_OUTPUT = [
    'check-mutation-run: mutations=4273 files=33 tested=3997 score=93.54 minimum=100.00',
    'FAIL: 30 mutant(s) survived',
    'FAIL: 246 mutant(s) uncovered by any test',
    '  UNCOVERED inc/shortcodes/class-map.php > Line 23: RemoveArrayItem - ID: 1f783dad4468f914',
    '  UNTESTED inc/shortcodes/class-alert.php > Line 87: EmptyStringToNotEmpty - ID: 9e7ff8fa10198620',
    '  UNCOVERED inc/class-uams-shortcodes.php > Line 317: RemoveFunctionCall - ID: 6672f77e63ffaad0',
    '  TIMEOUT inc/slow.php > Line 4: IfNegated',
].join('\n')

function check(output, status) {
    const dir = scratch()
    try {
        writeFileSync(join(dir, 'fixture.out'), `${output}\n`)
        stub(dir, 'php', `cat "${sh(join(dir, 'fixture.out'))}"; exit ${status}`)
        const r = run(dir, 'Check the mutation run', { MODE: 'full' })
        return r
    } finally {
        done(dir)
    }
}

test('the checker\'s list of mutants is left out, with a count, and its FAIL lines and status stay', () => {
    const r = check(FAIL_OUTPUT, 1)
    assert.equal(r.status, 1, 'the checker exited 1, so the step does')
    assert.match(r.stdout, /^FAIL: 30 mutant\(s\) survived$/m)
    assert.match(r.stdout, /^FAIL: 246 mutant\(s\) uncovered by any test$/m)
    assert.doesNotMatch(r.stdout, /ID: [0-9a-f]{16}/)
    assert.match(r.stdout, /^3 untested or uncovered mutant\(s\) are listed once/m)
    assert.match(r.stdout, /TIMEOUT inc\/slow\.php/, 'a line of any other shape is kept')
})

test('a passing check prints what the checker printed and no count', () => {
    const r = check('check-mutation-run: mutations=10 files=1 tested=10 score=100.00 minimum=100.00', 0)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /score=100\.00/)
    assert.doesNotMatch(r.stdout, /listed once/)
})

// ---- the durations

function leg(log) {
    const dir = scratch()
    try {
        writeFileSync(join(dir, 'mutate.log'), log)
        return run(dir, 'Report the leg', { MODE: 'full', SHARD_ID: '0', SHARD_OF: '1', PATHS: '' })
    } finally {
        done(dir)
    }
}

test('the leg report prints the base suite, the mutation phase and their ratio', () => {
    const r = leg('  Tests:    849 passed (1472 assertions)\n  Duration: 4.45s\n  4273 Mutations for 33 Files created\n  Mutations: 30 untested, 246 uncovered, 3997 tested\n  Score:     93.54%\n  Duration:  1,719.81s\n')
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^Durations: base suite 4\.45s, mutation phase 1719\.81s, ratio 386\.5$/m)
})

test('a log with no base suite, as a shard loading a shared coverage report writes, says so', () => {
    const r = leg('  4273 Mutations for 33 Files created\n  Mutations: 4273 tested\n  Score:     100.00%\n  Duration:  91.20s\n')
    assert.match(r.stdout, /^Durations: no base suite in this log, mutation phase 91\.20s$/m)
})

test('a log with no mutation phase says so, and the colors Pest writes do not hide the durations', () => {
    const none = leg('  Tests:    1 passed\n  Duration: 1.00s\n')
    assert.match(none.stdout, /^Durations: the log holds no mutation phase duration$/m)
    const bold = (s) => `\u001b[1m${s}\u001b[0m`
    const colored = leg(`  Tests:    ${bold('3 passed')}\n  Duration: ${bold('2.00s')}\r\n  Score:     ${bold('100.00%')}\n  Duration:  ${bold('10.00s')}\n`)
    assert.match(colored.stdout, /^Durations: base suite 2\.00s, mutation phase 10\.00s, ratio 5\.0$/m)
})
