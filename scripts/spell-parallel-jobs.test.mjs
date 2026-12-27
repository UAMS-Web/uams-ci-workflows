// Run with `node --test scripts/*.test.mjs`. Covers the two optional jobs of UAMS-Web/uams-ci-workflows#222 by running
// the workflow's own steps, extracted from `.github/workflows/ci.yml`, as GitHub runs a `bash` step
// (`bash -eo pipefail`):
//
// - `spell`: the `Spell check` step in a fixture repository whose pull-request branch changes files, with a stand-in
//   for cspell that records the arguments it receives. This proves the step picks the right files, passes each as one
//   argument, and fails when cspell reports a problem, is missing or prints no count. It does not run the real cspell:
//   whether an unknown word fails is cspell's own behavior, and the first caller's run is where that is shown.
// - `parallel-safety`: the `Find the script` step, in a fixture with and without the script, and the `Run` step's text.
// - Both jobs off (the default) leave the `result` verdict unchanged, and on with the job skipped fail it.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { chainResult, declaredInputs, defaultInputs, runStep, stepOf } from './chain-result.mjs'
import { jobBlocks } from './php-pin.mjs'
import { chainText } from './workflow-text.mjs'

const text = chainText()
const defaults = defaultInputs(text)

// A native Windows jq prints CRLF, which the `result` step's `read` keeps on every result word, so that step reads no
// job as `success` there (the same reason chain-result.test.mjs fails on such a machine). A Linux runner is unaffected.
const jqProbe = spawnSync('bash', ['-c', "echo '{\"a\":\"x\"}' | jq -r .a"], { encoding: 'utf8' })
const jqCrlf = jqProbe.error !== undefined || jqProbe.status !== 0 || jqProbe.stdout.includes('\r')
const jqSkip = jqCrlf ? 'jq prints CRLF (or is missing) on this machine; the result step is run on a Linux runner' : false

const scratch = mkdtempSync(join(tmpdir(), 'spell-parallel-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

const git = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
    return r.stdout
}

let n = 0
const write = (dir, path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
}

/** A stand-in cspell: records its arguments, then behaves as `STUB_MODE` says. */
const STUB = `import { appendFileSync } from 'node:fs'
appendFileSync('stub.args', JSON.stringify(process.argv.slice(2)) + '\\n')
const files = process.argv.length - 5
switch (process.env.STUB_MODE ?? 'clean') {
    case 'clean': console.log('CSpell: Files checked: ' + files + ', Issues found: 0 in 0 files.'); break
    case 'issues': console.log('a.md:1:1 - Unknown word (zzqx)\\nCSpell: Files checked: ' + files + ', Issues found: 1 in 1 file.'); process.exit(1); break
    case 'silent': console.log('nothing to say'); break
    case 'zero': console.log('CSpell: Files checked: 0, Issues found: 0 in 0 files.'); break
}
`

/**
 * A pull-request checkout: \`main\` has \`base.md\`, \`origin/main\` points at it, and the branch applies \`change\`
 * (a path to content, or null to delete the path).
 */
function pullRequest(change, { cspell = true } = {}) {
    const dir = join(scratch, `pr${n++}`)
    mkdirSync(dir)
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'config', 'user.email', 't@example.test')
    git(dir, 'config', 'user.name', 't')
    write(dir, 'base.md', 'base\n')
    write(dir, 'gone.md', 'gone\n')
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'base')
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    git(dir, 'checkout', '-q', '-b', 'pr')
    for (const [path, content] of Object.entries(change)) {
        if (content === null) git(dir, 'rm', '-q', path)
        else write(dir, path, content)
    }
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'change')
    if (cspell) {
        // Written after the commit, so it is untracked and never part of the diff.
        write(dir, 'node_modules/cspell/package.json', JSON.stringify({ name: 'cspell', bin: { cspell: 'bin.mjs' } }))
        write(dir, 'node_modules/cspell/bin.mjs', STUB)
    }
    return dir
}

const spell = stepOf(text, 'spell', 'Spell check')

/** The step's own `env:` expressions are evaluated for these values, then it runs in \`dir\`. */
function runSpell(dir, { event = 'pull_request', base = 'main', command = 'echo whole-tree', mode = 'clean' } = {}) {
    const r = runStep(spell.run, { EVENT: event, BASE_REF: base, COMMAND: command, STUB_MODE: mode }, dir)
    const argsFile = join(dir, 'stub.args')
    const calls = existsSync(argsFile) ? readFileSync(argsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []
    return { ...r, calls }
}

describe('the spell and parallel-safety inputs', () => {
    const declared = declaredInputs(text)

    it('declares the four inputs with their types and defaults', () => {
        assert.deepEqual(declared.spell, { type: 'boolean', default: false })
        assert.deepEqual(declared['spell-command'], { type: 'string', default: 'npm run spell' })
        assert.deepEqual(declared['parallel-safety'], { type: 'boolean', default: false })
        assert.deepEqual(declared['parallel-safety-script'], { type: 'string', default: 'scripts/check-parallel-safe-tests.php' })
    })

    it('gates each job on its own input', () => {
        const jobs = jobBlocks(text)
        assert.match(jobs.spell, /^ {4}if: inputs\.spell$/m)
        assert.match(jobs['parallel-safety'], /^ {4}if: inputs\.parallel-safety$/m)
    })

    it('passes the script and command through the environment, never an expression in the shell', () => {
        const jobs = jobBlocks(text)
        for (const id of ['spell', 'parallel-safety']) {
            for (const m of jobs[id].matchAll(/^ {10,}run: [|](?:\n( {12,}.*|))+/gm)) assert.doesNotMatch(m[0], /\$\{\{/, id)
        }
    })
})

describe('the result job with the new jobs', () => {
    it('lists both jobs in its needs and passes with both off and skipped', { skip: jqSkip }, () => {
        const r = chainResult(text, { spell: 'skipped', 'parallel-safety': 'skipped' }, defaults)
        assert.equal(r.status, 0, r.stdout)
        assert.match(r.env.SWITCHED_OFF, /\bspell\b/)
        assert.match(r.env.SWITCHED_OFF, /\bparallel-safety\b/)
        assert.match(r.stdout, /^spell skipped$/m)
        assert.match(r.stdout, /^parallel-safety skipped$/m)
    })

    it('fails when a job its input switched on was skipped, or failed', { skip: jqSkip }, () => {
        for (const [id, input] of [['spell', 'spell'], ['parallel-safety', 'parallel-safety']]) {
            for (const result of ['skipped', 'failure']) {
                const r = chainResult(text, { [id]: result }, { ...defaults, [input]: true })
                assert.equal(r.status, 1, `${id} ${result}`)
                assert.match(r.stdout, new RegExp(`::error::${id} reported ${result}`))
            }
            assert.equal(chainResult(text, { [id]: 'success' }, { ...defaults, [input]: true }).status, 0, id)
        }
    })

    it('reads the switched-off list through a format template that has a placeholder per entry', () => {
        const line = text.match(/SWITCHED_OFF: \$\{\{ format\('((?:\{\d+\})+)', (.*)\) \}\}$/m)
        assert.ok(line, 'no SWITCHED_OFF format expression')
        const placeholders = line[1].match(/\{\d+\}/g).length
        const entries = line[2].match(/\|\| ''/g).length
        assert.equal(placeholders, entries)
    })
})

describe('the Spell check step', () => {
    it('runs cspell once over the changed prose and code files, each as one argument, and skips the rest', () => {
        const dir = pullRequest({ 'docs/a b.md': 'x\n', 'src/m.mjs': 'x\n', 'c.yml': 'x\n', 'img.png': 'x\n', 'gone.md': null })
        const r = runSpell(dir)
        assert.equal(r.status, 0, r.stdout + r.stderr)
        assert.equal(r.calls.length, 1)
        const [call] = r.calls
        assert.deepEqual(call.slice(0, 3), ['lint', '--dot', '--no-progress'])
        assert.deepEqual(call.slice(3).sort(), ['c.yml', 'docs/a b.md', 'src/m.mjs'])
    })

    it('does not pass a deleted file', () => {
        const dir = pullRequest({ 'gone.md': null, 'new.md': 'x\n' })
        assert.deepEqual(runSpell(dir).calls[0].slice(3), ['new.md'])
    })

    it('fails when git cannot compare the branch with the base, and never reads that as no changed file', () => {
        // A branch with no history in common with the base: `origin/main` is there, but the comparison fails (#272).
        const dir = pullRequest({ 'a.md': 'x\n' })
        git(dir, 'checkout', '-q', '--orphan', 'unrelated')
        git(dir, 'commit', '-q', '-m', 'unrelated')
        const r = runSpell(dir)
        assert.equal(r.status, 1, r.stdout + r.stderr)
        assert.match(r.stdout, /^::error::git could not compare origin\/main with HEAD/m)
        assert.doesNotMatch(r.stdout, /nothing to spell check/)
        assert.equal(r.calls.length, 0)
    })

    it('fails when cspell reports an issue, and passes the same change when it does not', () => {
        const change = { 'a.md': 'zzqx\n' }
        const bad = runSpell(pullRequest(change), { mode: 'issues' })
        assert.equal(bad.status, 1)
        assert.match(bad.stdout, /Unknown word \(zzqx\)/)
        assert.match(bad.stdout, /::error::cspell reported a problem \(status 1\)/)
        assert.equal(runSpell(pullRequest(change), { mode: 'clean' }).status, 0)
    })

    it('fails when cspell prints no count, rather than passing having shown nothing', () => {
        const r = runSpell(pullRequest({ 'a.md': 'x\n' }), { mode: 'silent' })
        assert.equal(r.status, 1)
        assert.match(r.stdout, /printed no 'Files checked' line/)
    })

    it('notes, and passes, when cspell checked none of the changed files', () => {
        const r = runSpell(pullRequest({ 'a.md': 'x\n' }), { mode: 'zero' })
        assert.equal(r.status, 0)
        assert.match(r.stdout, /::notice::cspell checked none of the 1 changed file\(s\)/)
    })

    it('passes with a notice, running nothing, when no changed file is one cspell reads', () => {
        const dir = pullRequest({ 'img.png': 'x\n' })
        const r = runSpell(dir)
        assert.equal(r.status, 0)
        assert.match(r.stdout, /nothing to spell check/)
        assert.equal(r.calls.length, 0)
    })

    it('fails, naming the cause, when cspell is not installed', () => {
        const r = runSpell(pullRequest({ 'a.md': 'x\n' }, { cspell: false }))
        assert.equal(r.status, 1)
        assert.match(r.stdout, /::error::cspell is not installed/)
    })

    it('fails when the base branch is not in the checkout', () => {
        const r = runSpell(pullRequest({ 'a.md': 'x\n' }), { base: 'develop' })
        assert.equal(r.status, 1)
        assert.match(r.stdout, /::error::origin\/develop is not in the checkout/)
    })

    it('runs the whole-tree command on any other event, and fails when it fails', () => {
        const dir = pullRequest({ 'a.md': 'x\n' })
        const ok = runSpell(dir, { event: 'push', command: 'echo whole-tree-ran' })
        assert.equal(ok.status, 0)
        assert.match(ok.stdout, /whole-tree-ran/)
        assert.equal(ok.calls.length, 0)
        const bad = runSpell(dir, { event: 'schedule', command: 'echo before; exit 3' })
        assert.equal(bad.status, 3)
    })

    it('leaves no file in the checkout', () => {
        const dir = pullRequest({ 'a.md': 'x\n' })
        runSpell(dir)
        const stray = git(dir, 'status', '--porcelain', '--untracked-files=all').split('\n').filter((l) => l && !/ node_modules\/| stub\.args$/.test(l))
        assert.deepEqual(stray, [])
    })
})

describe('the Find the script step', () => {
    const find = stepOf(text, 'parallel-safety', 'Find the script')
    const run = stepOf(text, 'parallel-safety', 'Run the parallel-safety script')

    it('passes when the script exists and fails, naming the input, when it does not', () => {
        const dir = join(scratch, `ps${n++}`)
        mkdirSync(dir)
        const missing = runStep(find.run, { SCRIPT: 'scripts/check-parallel-safe-tests.php' }, dir)
        assert.equal(missing.status, 1)
        assert.match(missing.stdout, /::error::parallel-safety is on but scripts\/check-parallel-safe-tests\.php does not exist/)
        assert.match(missing.stdout, /parallel-safety-script/)
        write(dir, 'scripts/check-parallel-safe-tests.php', '<?php\n')
        assert.equal(runStep(find.run, { SCRIPT: 'scripts/check-parallel-safe-tests.php' }, dir).status, 0)
    })

    it('reads a script at another path from the input', () => {
        const dir = join(scratch, `ps${n++}`)
        mkdirSync(dir)
        write(dir, 'tools/ps.php', '<?php\n')
        assert.equal(runStep(find.run, { SCRIPT: 'tools/ps.php' }, dir).status, 0)
        assert.equal(runStep(find.run, { SCRIPT: 'scripts/other.php' }, dir).status, 1)
    })

    it('runs the named script with php, quoted', () => {
        const job = jobBlocks(text)['parallel-safety']
        assert.match(job, /^ {8}run: php "\$SCRIPT"$/m)
        assert.equal(run.env.SCRIPT, '${{ inputs.parallel-safety-script }}')
    })

    it('checks the script before PHP is installed', () => {
        const names = [...jobBlocks(text)['parallel-safety'].matchAll(/^ {6}- (?:name|uses): (.+)$/gm)].map((m) => m[1])
        assert.ok(names.indexOf('Find the script') < names.indexOf('shivammathur/setup-php@v2'), names.join(' | '))
    })
})
