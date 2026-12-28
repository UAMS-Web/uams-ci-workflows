// Run with `node --test scripts/empty-command.test.mjs`.
//
// `bash -c ""` exits 0, so a job handed an empty command passes having run nothing. `vitest`, `vite-build`,
// `browser-tests` and `spell` did (UAMS-Web/uams-ci-workflows#269). These tests run each step's own text, read out of
// `ci.yml`, under bash, and refuse any step of that file that runs the command without checking it first.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { jobBlocks } from './php-pin.mjs'

const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const jobs = jobBlocks(ci)

const RUNS_COMMAND = /bash (?:-eo pipefail )?-c "\$COMMAND/
const STRICT = /bash -eo pipefail -c "\$COMMAND/
const CHECKS_COMMAND = /if \[ -z "\$COMMAND" \]; then echo "::error::[^"]*-command is empty"; exit 1; fi/

/** The steps of a job that run `$COMMAND`, each with its `run:` text. */
function commandSteps(job) {
    return job
        .split(/^ {6}- /m)
        .slice(1)
        .filter((step) => RUNS_COMMAND.test(step))
        .map((step) => {
            const lines = step.split('\n')
            const at = lines.findIndex((line) => /^ {8}run: /.test(line))
            assert.notEqual(at, -1, 'the step has a run: key')
            const inline = lines[at].slice('        run: '.length)
            if (inline !== '|') return { step, run: inline }
            const body = []
            for (const line of lines.slice(at + 1)) {
                if (line !== '' && !line.startsWith('          ')) break
                body.push(line.slice(10))
            }
            return { step, run: body.join('\n') }
        })
}

/** Runs a step's text as the runner does, with the command given and an event that makes `spell` run it. */
function run(text, command, event = 'push') {
    const out = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', text], {
        env: { ...process.env, COMMAND: command, EVENT: event, BASE_REF: 'main' },
        encoding: 'utf8',
    })
    assert.equal(out.error, undefined)
    return out
}

/** The default an input declares under `workflow_call`. */
function defaultOf(input) {
    const block = new RegExp(`^ {6}${input}:\\n((?: {8}.*\\n)+)`, 'm').exec(ci)
    assert.ok(block, `${input} is declared`)
    return /^ {8}default: (.+)$/m.exec(block[1])?.[1]
}

for (const name of ['vitest', 'vite-build', 'browser-tests', 'spell']) {
    describe(`the \`${name}\` job`, () => {
        const steps = commandSteps(jobs[name])
        const [{ step, run: text }] = steps

        it('has one step that runs the command, and hands it the input', () => {
            assert.equal(steps.length, 1)
            assert.ok(step.includes(`\n          COMMAND: \${{ inputs.${name}-command }}\n`))
        })

        it('fails on an empty command, naming the input', () => {
            const out = run(text, '')
            assert.equal(out.status, 1, out.stderr)
            assert.equal(out.stdout, `::error::${name} is on but ${name}-command is empty\n`)
        })

        it('runs a command that is given, and fails when it fails', () => {
            const passed = run(text, 'echo it-ran')
            assert.equal(passed.status, 0, passed.stderr)
            assert.match(passed.stdout, /^it-ran$/m)
            assert.equal(run(text, 'exit 7').status, 7)
        })

        it('fails when a line before the last one fails, or a command of a pipeline does (#279)', () => {
            const lines = run(text, 'false\necho last')
            assert.equal(lines.status, 1, lines.stderr)
            assert.doesNotMatch(lines.stdout, /^last$/m)
            assert.equal(run(text, 'false | cat').status, 1)
        })

        it('has a default, so a caller that leaves the input unset runs that', () => {
            assert.match(defaultOf(`${name}-command`) ?? '', /^npm run \S+$/)
        })
    })
}

it('`spell` fails on an empty command on a pull request too, where the command does not run', () => {
    const out = run(commandSteps(jobs.spell)[0].run, '', 'pull_request')
    assert.equal(out.status, 1, out.stderr)
    assert.match(out.stdout, /^::error::spell is on but spell-command is empty$/m)
})

describe('every step of `ci.yml` that runs `$COMMAND`', () => {
    const found = Object.entries(jobs).flatMap(([name, job]) => commandSteps(job).map((s) => ({ name, ...s })))

    it('checks for an empty command before it runs it', () => {
        assert.ok(found.length >= 10, `found ${found.length} steps`)
        for (const { name, run: text } of found) {
            const check = text.search(CHECKS_COMMAND)
            assert.ok(check !== -1 && check < text.search(RUNS_COMMAND), `${name} runs its command unchecked`)
        }
    })

    it('stops at the first failure, as a step with `shell: bash` does (#279)', () => {
        for (const { name, run: text } of found) assert.match(text, STRICT, name)
        assert.doesNotMatch('bash -c "$COMMAND"', STRICT)
    })

    it('has the same options in `mutate.yml`', () => {
        const mutate = readFileSync(new URL('../.github/workflows/mutate.yml', import.meta.url), 'utf8')
        const lines = mutate.split('\n').filter((line) => RUNS_COMMAND.test(line))
        assert.equal(lines.length, 3)
        for (const line of lines) assert.match(line, STRICT)
    })

    it('is searched by a pattern that misses a step without the check', () => {
        assert.equal('bash -c "$COMMAND"'.search(CHECKS_COMMAND), -1)
    })
})
