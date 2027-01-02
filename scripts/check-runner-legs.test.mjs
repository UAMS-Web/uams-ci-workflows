// Run with `node --test scripts/*.test.mjs`. The fixtures are a real run: UAMS-Web/wordpress-plugin-template's `CI`
// run on 7b964ac4fd546666e2822735a153e652ebb6c893, its caller workflow at that commit, and `ci.yml` at
// v0.10.1, the tag that caller pins. The planted mismatches are edits of that run's check run names.

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, copyFileSync, symlinkSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { parseWorkflow, parseCallerInputs, parseNamesFile, compareLegs, conditionHolds, expectedRunners, nestedReader } from './check-runner-legs.mjs'
import { jobBlocks } from './php-pin.mjs'

// Every folder the tests make goes in here, so one hook removes them, also after a failed test (#305).
const scratch = mkdtempSync(join(tmpdir(), 'runner-legs-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

/** Each job of a workflow with an `os:` matrix, as [job id, the matrix value as written]. */
const jobMatrices = (text) => Object.entries(jobBlocks(text)).flatMap(([id, job]) => {
    const os = job.match(/^ {8}os: (.+)$/m)
    return os ? [[id, os[1]]] : []
})

const isTrue = (value) => String(value).toLowerCase() === 'true'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const ciText = () => readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8')
const fixtures = join(here, 'fixtures', 'runner-legs')
const workflowPath = join(fixtures, 'ci-v0.10.1.yml')
const callerPath = join(fixtures, 'template-7b964ac-ci.yml')
const namesPath = join(fixtures, 'template-7b964ac-check-runs.txt')
const workflow = parseWorkflow(readFileSync(workflowPath, 'utf8'))
const caller = parseCallerInputs(readFileSync(callerPath, 'utf8'))
const realNames = readFileSync(namesPath, 'utf8').split('\n').filter((l) => l !== '')

const findingsFor = (names, inputs = caller) => compareLegs(workflow, inputs, names).findings

test('the real run passes against the workflow it called', () => {
    assert.deepEqual(findingsFor(realNames), [])
})

test('the real run reached all three runners for pest and mutate-ignore', () => {
    for (const job of ['Pest', 'Mutation annotations (none inert)']) {
        for (const os of ['ubuntu-latest', 'windows-latest', 'macos-latest']) {
            assert.ok(realNames.includes(`checks / ${job} (${os})`), `${job} on ${os} is in the fixture`)
        }
    }
})

test('a leg missing from a three-runner job fails, naming the job and the runners it ran on', () => {
    const names = realNames.filter((n) => n !== 'checks / Pest (macos-latest)')
    const findings = findingsFor(names)
    assert.equal(findings.length, 1)
    assert.match(findings[0], /job `pest` ran on ubuntu-latest, windows-latest, expected macos-latest, ubuntu-latest, windows-latest \(missing macos-latest\)/)
})

test('an extra leg on a Linux-only job fails', () => {
    const findings = findingsFor([...realNames, 'checks / Pint (windows-latest)'])
    assert.equal(findings.length, 1)
    assert.match(findings[0], /job `pint` .*unexpected windows-latest/)
})

test('a job skipped before its matrix expanded fails', () => {
    const names = realNames.filter((n) => !n.startsWith('checks / Pest (')).concat('checks / Pest (${{ matrix.os }})')
    const findings = findingsFor(names)
    assert.equal(findings.length, 1)
    assert.match(findings[0], /job `pest` ran on no runner, .*skipped before its matrix expanded/)
})

test('an unexpanded check run beside a full set of legs still fails', () => {
    const findings = findingsFor([...realNames, 'checks / Pest (${{ matrix.os }})'])
    assert.equal(findings.length, 1)
    assert.match(findings[0], /job `pest` ran on macos-latest, ubuntu-latest, windows-latest, .*\(skipped before its matrix expanded\)/)
})

test('a job its input switched off that ran anyway fails', () => {
    const names = realNames.filter((n) => !n.startsWith('checks / Vite build')).concat('checks / Vite build (ubuntu-latest)')
    const findings = findingsFor(names)
    assert.equal(findings.length, 1)
    assert.match(findings[0], /job `vite-build` is switched off by `vite-build` but ran on ubuntu-latest/)
})

test('a check run no job names fails', () => {
    const findings = findingsFor([...realNames, 'checks / Something new (ubuntu-latest)'])
    assert.equal(findings.length, 1)
    assert.match(findings[0], /matches no job/)
})

test('check runs of other workflows and jobs are not read', () => {
    assert.deepEqual(findingsFor([...realNames, 'Analyze (python)', 'Integration (single)', 'CI']), [])
})

test('linux-only takes the three-runner jobs to ubuntu-latest, and the old linux-only run passes under it', () => {
    const inputs = { ...caller, 'linux-only': 'true' }
    assert.deepEqual(expectedRunners(workflow.jobs.pest, { ...workflow.defaults, ...inputs }), ['ubuntu-latest'])
    const linuxNames = realNames.filter((n) => !/\((windows|macos)-latest\)$/.test(n))
    assert.deepEqual(findingsFor(linuxNames, inputs), [])
    assert.equal(findingsFor(realNames, inputs).length, 2)
})

// The workflow this repository publishes, where a caller that passes no leg input runs every job on `ubuntu-latest`
// only (UAMS-Web/uams-ci-workflows#70). Check run names are built from each job's own name and the runners the
// classification expects, so each combination of inputs is compared with a run that did exactly what it asked.
const live = parseWorkflow(ciText(), nestedReader(root))

const namesFor = (inputs) => {
    const all = { ...live.defaults, ...inputs }
    return Object.values(live.jobs).flatMap((job) => {
        const want = expectedRunners(job, all)
        if (want === 'off') return []
        // A name that states the run's mode (UAMS-Web/uams-ci-workflows#91) reads as a pull request's, 'changed files'; the shard
        // suffix expression is empty for one shard.
        return want.map((os) => `checks / ${job.name.replace(/\$\{\{\s*matrix\.os\s*\}\}/g, os).replace(/\$\{\{[^}]*github\.event_name[^}]*\}\}/g, 'changed files').replace(/\$\{\{.*?\}\}/g, '')}`)
    })
}
const liveFindings = (names, inputs = {}) => compareLegs(live, inputs, names).findings
const runnersOf = (id, inputs = {}) => expectedRunners(live.jobs[id], { ...live.defaults, ...inputs })

test('a caller that passes no leg input runs every job on ubuntu-latest only', () => {
    assert.equal(isTrue(live.defaults['linux-only']), true)
    for (const id of ['pest', 'mutate-ignore', 'vitest', 'mutation-smoke', 'pint', 'mutate']) {
        assert.deepEqual(runnersOf(id, { vitest: 'true', 'mutation-smoke': 'true' }), ['ubuntu-latest'], id)
    }
    const names = namesFor({ vitest: 'true', 'mutation-smoke': 'true' })
    assert.ok(names.length > 10, `built ${names.length} names`)
    assert.ok(names.every((n) => !/\((windows|macos)-latest\)$/.test(n)))
    assert.deepEqual(liveFindings(names, { vitest: 'true', 'mutation-smoke': 'true' }), [])
})

test('a Windows or macOS leg a default caller did not ask for fails, and so does a Linux leg that went missing', () => {
    const inputs = { vitest: 'true', 'mutation-smoke': 'true' }
    const names = namesFor(inputs)
    const extra = liveFindings([...names, 'checks / Pest (macos-latest)'], inputs)
    assert.equal(extra.length, 1)
    assert.match(extra[0], /job `pest` ran on macos-latest, ubuntu-latest, expected ubuntu-latest \(unexpected macos-latest\)/)
    const missing = liveFindings(names.filter((n) => n !== 'checks / Pest (ubuntu-latest)'), inputs)
    assert.equal(missing.length, 1)
    assert.match(missing[0], /job `pest` ran on no runner, expected ubuntu-latest \(missing ubuntu-latest\)/)
})

test('linux-only: false gives each job the runners its classification names', () => {
    const inputs = { 'linux-only': 'false', vitest: 'true', 'mutation-smoke': 'true' }
    for (const id of ['pest', 'vitest', 'mutation-smoke']) {
        assert.deepEqual(runnersOf(id, inputs).slice().sort(), ['macos-latest', 'ubuntu-latest', 'windows-latest'], id)
    }
    for (const id of ['pint', 'rector', 'phpstan', 'mutate-ignore']) assert.deepEqual(runnersOf(id, inputs), ['ubuntu-latest'], id)
    assert.deepEqual(runnersOf('mutate', inputs), ['ubuntu-latest'], 'mutate stays on Ubuntu')
    const names = namesFor(inputs)
    assert.deepEqual(liveFindings(names, inputs), [])
    const findings = liveFindings(names.filter((n) => n !== 'checks / Pest (macos-latest)'), inputs)
    assert.equal(findings.length, 1)
    assert.match(findings[0], /job `pest` ran on ubuntu-latest, windows-latest, expected macos-latest, ubuntu-latest, windows-latest \(missing macos-latest\)/)
})

// UAMS-Web/uams-ci-workflows#266. The classification says what a run is held to; the matrix says what it asks for. This reads the
// matrix itself, so a job classified Linux only whose matrix still widened under `linux-only: false` fails here.
test('only pest, vitest and mutation-smoke read linux-only in their matrix, and mutate-ignore is widened by name alone', () => {
    const matrices = [...jobMatrices(ciText()), ...jobMatrices(readFileSync(join(root, '.github', 'workflows', 'mutate.yml'), 'utf8'))]
    assert.deepEqual(matrices.filter(([, os]) => /inputs\.linux-only/.test(os)).map(([id]) => id).sort(), ['mutation-smoke', 'pest', 'vitest'])
    const own = Object.fromEntries(matrices)['mutate-ignore']
    assert.match(own, /inputs\.all-platform-jobs\), ' mutate-ignore '\) && '\["ubuntu-latest","windows-latest","macos-latest"\]'/)
    assert.match(own, /inputs\.windows-jobs\), ' mutate-ignore '\) && '\["ubuntu-latest","windows-latest"\]' \|\| '\["ubuntu-latest"\]'\) \}\}$/)
    assert.deepEqual(runnersOf('mutate-ignore', { 'linux-only': 'false', 'all-platform-jobs': 'mutate-ignore' }).slice().sort(), ['macos-latest', 'ubuntu-latest', 'windows-latest'])
    assert.deepEqual(runnersOf('mutate-ignore', { 'windows-jobs': 'mutate-ignore' }), ['ubuntu-latest', 'windows-latest'])
})

test('a caller that still passes linux-only: true runs exactly as a caller that passes nothing', () => {
    const base = { vitest: 'true', 'mutation-smoke': 'true' }
    assert.deepEqual(namesFor({ ...base, 'linux-only': 'true' }), namesFor(base))
    assert.deepEqual(liveFindings(namesFor(base), { ...base, 'linux-only': 'true' }), [])
})

test('all-platform-jobs and windows-jobs raise the jobs they name on top of the default', () => {
    assert.deepEqual(runnersOf('pint', { 'all-platform-jobs': 'pint' }).slice().sort(), ['macos-latest', 'ubuntu-latest', 'windows-latest'])
    assert.deepEqual(runnersOf('pest', { 'windows-jobs': 'pest' }), ['ubuntu-latest', 'windows-latest'])
    assert.deepEqual(runnersOf('pest', { 'all-platform-jobs': 'pint' }), ['ubuntu-latest'], 'a job not named stays on Ubuntu')
    assert.deepEqual(runnersOf('mutate', { 'all-platform-jobs': 'mutate' }), ['ubuntu-latest'])
    const inputs = { 'all-platform-jobs': 'pint', 'windows-jobs': 'pest' }
    const names = namesFor(inputs)
    assert.deepEqual(liveFindings(names, inputs), [])
    assert.equal(liveFindings(names.filter((n) => n !== 'checks / Pint (windows-latest)'), inputs).length, 1)
})

test('all-platform-jobs and windows-jobs widen and narrow a job', () => {
    const d = workflow.defaults
    assert.deepEqual(expectedRunners(workflow.jobs.pint, { ...d, 'all-platform-jobs': 'pint' }), ['ubuntu-latest', 'windows-latest', 'macos-latest'])
    assert.deepEqual(expectedRunners(workflow.jobs.pest, { ...d, 'windows-jobs': 'pest' }), ['ubuntu-latest', 'windows-latest'])
    assert.deepEqual(expectedRunners(workflow.jobs.mutate, { ...d, 'all-platform-jobs': 'mutate' }), ['ubuntu-latest'])
    assert.deepEqual(expectedRunners(workflow.jobs.pest, { ...d, 'windows-jobs': 'pest', 'all-platform-jobs': 'pest' }), ['ubuntu-latest', 'windows-latest', 'macos-latest'])
    assert.deepEqual(expectedRunners(workflow.jobs.pest, { ...d, 'all-platform-jobs': 'pest-x' }), ['ubuntu-latest', 'windows-latest', 'macos-latest'])
    assert.deepEqual(expectedRunners(workflow.jobs.pint, { ...d, 'all-platform-jobs': 'pint-x' }), ['ubuntu-latest'])
})

test('a three-runner job whose runs-on was fixed to one runner fails', () => {
    const text = readFileSync(workflowPath, 'utf8')
        .replace('    name: Pest (${{ matrix.os }})', '    name: Pest')
        .replace(/(  pest:\n(?:    .*\n)*?)    runs-on: \$\{\{ matrix\.os \}\}/, '$1    runs-on: ubuntu-latest')
    const narrowed = parseWorkflow(text)
    assert.equal(narrowed.jobs.pest.runsOn, 'ubuntu-latest', 'the edit applied')
    const names = realNames.filter((n) => !n.startsWith('checks / Pest (')).concat('checks / Pest')
    const findings = compareLegs(narrowed, caller, names).findings
    assert.equal(findings.length, 1)
    assert.match(findings[0], /job `pest` ran on ubuntu-latest, expected macos-latest, ubuntu-latest, windows-latest \(missing macos-latest, windows-latest\)/)
})

test('a gate written as an expression, and list and boolean inputs in any case, read as Actions reads them', () => {
    const text = readFileSync(workflowPath, 'utf8').replace('    if: inputs.vitest', '    if: ${{ inputs.vitest }}')
    assert.deepEqual(parseWorkflow(text).jobs.vitest.gates, ['vitest'])
    const d = workflow.defaults
    assert.deepEqual(expectedRunners(workflow.jobs.pint, { ...d, 'all-platform-jobs': 'Pint' }), ['ubuntu-latest', 'windows-latest', 'macos-latest'])
    assert.deepEqual(expectedRunners(workflow.jobs.pest, { ...d, 'linux-only': 'True' }), ['ubuntu-latest'])
    assert.equal(expectedRunners(workflow.jobs.vitest, { ...d, vitest: 'TRUE' }).length, 3)
})

test('a gate of two inputs joined by || is off only when both are false', () => {
    const live = parseWorkflow(ciText(), nestedReader(root))
    const job = live.jobs['mutate-ignore']
    const d = live.defaults
    assert.deepEqual(job.gates, ['mutate', 'mutate-ignore'])
    assert.equal(expectedRunners(job, { ...d, mutate: 'false', 'mutate-ignore': 'false' }), 'off')
    assert.equal(expectedRunners(job, { ...d, 'linux-only': 'false', mutate: 'false', 'mutate-ignore': 'true' }).length, 1)
    assert.equal(expectedRunners(job, { ...d, 'linux-only': 'false', mutate: 'true', 'mutate-ignore': 'false' }).length, 1)
    assert.equal(expectedRunners(job, { ...d, mutate: 'false', 'mutate-ignore': 'true' }).length, 1, 'the default is one runner')
    assert.deepEqual(expectedRunners(job, { ...d, mutate: 'false', 'mutate-ignore': 'true', 'linux-only': 'true' }), ['ubuntu-latest'])
})

test('every job in the workflow this repository publishes is classified', () => {
    const live = parseWorkflow(ciText(), nestedReader(root))
    const ids = Object.keys(live.jobs)
    assert.ok(ids.length >= 18, `read ${ids.length} jobs`)
    assert.deepEqual(ids.filter((id) => !live.jobs[id].classification), [])
})

test('the caller parser reads the `with:` of the named job only', () => {
    assert.equal(caller['pest-command'], 'composer test:unit')
    assert.equal(caller['floor-lint-php'], '8.2')
    assert.equal(caller['linux-only'], undefined)
    assert.equal(parseCallerInputs(readFileSync(callerPath, 'utf8'), 'no-such-job'), null)
})

const run = (args) => spawnSync(process.execPath, [join(here, 'check-runner-legs.mjs'), ...args], { encoding: 'utf8' })

test('started through a symbolic link, the command still runs main() and refuses with 2 on missing arguments', (t) => {
    const dir = realpathSync(mkdtempSync(join(scratch, 'link-')))
    const real = join(dir, 'real')
    const link = join(dir, 'link')
    mkdirSync(real)
    copyFileSync(join(here, 'check-runner-legs.mjs'), join(real, 'check.mjs'))
    try {
        symlinkSync(real, link, 'junction')
    } catch (e) {
        t.skip(`cannot create a link here: ${e.code}`)
        return
    }
    const viaReal = spawnSync(process.execPath, [join(real, 'check.mjs')], { encoding: 'utf8' })
    const viaLink = spawnSync(process.execPath, [join(link, 'check.mjs')], { encoding: 'utf8' })
    assert.equal(viaReal.status, 2, 'control: the resolved path reaches main() and refuses')
    assert.equal(viaLink.status, viaReal.status)
    assert.equal(viaLink.stderr, viaReal.stderr)
})

test('the command exits 0 on the real run, 1 on a planted mismatch, 2 on nothing to compare', () => {
    const dir = mkdtempSync(join(scratch, 'names-'))
    const narrowed = join(dir, 'narrowed.txt')
    writeFileSync(narrowed, realNames.filter((n) => n !== 'checks / Pest (macos-latest)').join('\n'))
    const empty = join(dir, 'empty.txt')
    writeFileSync(empty, 'Analyze (python)\n')
    const base = ['--workflow', workflowPath, '--caller', callerPath, '--names']
    const ok = run([...base, namesPath])
    assert.equal(ok.status, 0, ok.stderr)
    const bad = run([...base, narrowed])
    assert.equal(bad.status, 1)
    assert.match(bad.stderr, /job `pest`.*missing macos-latest/)
    const none = run([...base, empty])
    assert.equal(none.status, 2)
    assert.match(none.stderr, /nothing was compared/)
})

// UAMS-Web/uams-ci-workflows#141. A real run with `mutate: false`: UAMS-Web/uamswp-admin-columns's `CI` run 47938749262 on
// 85d6b3f3826131d90c2977d77e077244da180dce, its caller workflow at that commit, `ci.yml` at v0.20.0 (the tag it pins), and
// the run's check runs with their conclusions. Its `Runner legs` job failed on `mutate-plan`, `mutate-coverage` and `mutate`,
// all three skipped: two have a fixed name, and `mutate`'s unexpanded name carries the shard expression after the runner.
const acWorkflow = parseWorkflow(readFileSync(join(fixtures, 'ci-v0.20.0.yml'), 'utf8'))
const acCallerPath = join(fixtures, 'admin-columns-85d6b3f-ci.yml')
const acCaller = parseCallerInputs(readFileSync(acCallerPath, 'utf8'))
const acNamesPath = join(fixtures, 'admin-columns-85d6b3f-check-runs.txt')
const acRuns = parseNamesFile(readFileSync(acNamesPath, 'utf8'))
const acFindings = (runs, inputs = acCaller) => compareLegs(acWorkflow, inputs, runs).findings

test('the mutate: false fixture is the run it claims to be', () => {
    assert.equal(acCaller.mutate, 'false')
    assert.equal(acRuns.length, 30)
    const skipped = acRuns.filter((cr) => cr.conclusion === 'skipped').map((cr) => cr.name)
    assert.ok(skipped.includes('checks / Plan the mutation shards'))
    assert.ok(skipped.includes('checks / Coverage report for the mutation shards'))
    assert.ok(skipped.some((n) => n.startsWith('checks / Mutation score (') && n.includes('${{ matrix.os }}${{')))
})

test('a skipped fixed-name job switched off by its input is not counted as run', () => {
    assert.deepEqual(acFindings(acRuns), [])
})

test('without its conclusion, a fixed-name check run reads as a job that ran', () => {
    const findings = acFindings(acRuns.map((cr) => cr.name))
    assert.deepEqual(findings, [
        'job `mutate-plan` is switched off by `mutate` but ran on ubuntu-latest',
        'job `mutate-coverage` is switched off by `mutate` but ran on ubuntu-latest',
    ])
})

test('a fixed-name job switched off whose check run did not conclude skipped still fails', () => {
    const runs = acRuns.map((cr) => (cr.name === 'checks / Plan the mutation shards' ? { ...cr, conclusion: 'success' } : cr))
    const findings = acFindings(runs)
    assert.equal(findings.length, 1)
    assert.match(findings[0], /job `mutate-plan` is switched off by `mutate` but ran on ubuntu-latest/)
})

test('a fixed-name job expected to run that was skipped fails as never started', () => {
    const findings = acFindings(acRuns, { ...acCaller, mutate: 'true' })
    const plan = findings.find((f) => f.includes('`mutate-plan`'))
    assert.match(plan, /job `mutate-plan` ran on no runner, expected ubuntu-latest \(missing ubuntu-latest; skipped\)/)
})

test('an unexpanded name with an expression after the runner reads as never started, with or without its conclusion', () => {
    const names = acRuns.map((cr) => cr.name)
    assert.ok(!acFindings(names).some((f) => f.startsWith('job `mutate` ')))
    const report = compareLegs(acWorkflow, acCaller, names).report
    assert.ok(report.includes('mutate: off by its input; ran on none'), report.join('\n'))
})

test('a shard suffix after the runner is not part of the runner', () => {
    const inputs = { mutate: 'true' }
    const mutate = (suffix) => compareLegs(live, inputs, [`checks / Mutation / Mutation score (full pass, with PCOV) (ubuntu-latest${suffix})`]).report.find((l) => l.startsWith('mutate:'))
    assert.equal(mutate(''), 'mutate: expected ubuntu-latest; ran on ubuntu-latest')
    assert.equal(mutate(', shard 2 of 3'), 'mutate: expected ubuntu-latest; ran on ubuntu-latest')
})

// A call job that is skipped does not expand into the jobs it calls: its run has one check run named after the call job,
// concluded `skipped`. Measured on this repository's run 47958181862 (a temporary probe, #141): a call switched off by its
// input reported `off / Mutation` skipped, and the same call switched on reported `on / Mutation / Plan` and
// `on / Mutation / Leg (ubuntu-latest)`.
test('a skipped nested call counts each job it calls as never started', () => {
    const calledIds = Object.values(live.jobs).filter((j) => (j.calls ?? []).includes('Mutation')).map((j) => j.id)
    assert.ok(calledIds.includes('mutate') && calledIds.includes('mutate-plan'), calledIds.join(', '))
    const skippedCall = { name: 'checks / Mutation', conclusion: 'skipped' }
    const off = { mutate: 'false', 'mutate-ignore': 'false' }
    assert.deepEqual(liveFindings([...namesFor(off), skippedCall], off), [])
    const on = { mutate: 'true' }
    const names = namesFor(on).filter((n) => !n.startsWith('checks / Mutation / '))
    const findings = liveFindings([...names, skippedCall], on)
    assert.ok(findings.length > 0)
    assert.ok(!findings.some((f) => /matches no job/.test(f)), findings.join('\n'))
    for (const id of calledIds.filter((id) => expectedRunners(live.jobs[id], { ...live.defaults, ...on }) !== 'off')) {
        assert.ok(findings.some((f) => f.startsWith(`job \`${id}\` ran on no runner`) && /skipped/.test(f)), `${id}: ${findings.join('\n')}`)
    }
})

test('a check run with a call name and a conclusion other than skipped is reported, not read as a skipped call', () => {
    const on = { mutate: 'true' }
    const findings = liveFindings([...namesFor(on), { name: 'checks / Mutation', conclusion: 'failure' }], on)
    assert.deepEqual(findings, ['check run `checks / Mutation` matches no job in the workflow'])
})

// UAMS-Web/uams-ci-workflows#273: three jobs start only where their `if:` holds for the event as well as the inputs.
const CONDITIONAL = {
    'changed-tests': 'checks / Changed tests against base (${{ matrix.os }})',
    'mutate-plan': 'checks / Mutation / Plan the mutation shards',
    'mutate-coverage': 'checks / Mutation / Coverage report for the mutation shards',
}
const skipIn = (names, ids) => names.map((n) => {
    const id = ids.find((i) => n === CONDITIONAL[i].replace('${{ matrix.os }}', 'ubuntu-latest'))
    return id ? { name: CONDITIONAL[id], conclusion: 'skipped' } : { name: n, conclusion: 'success' }
})
const eventFindings = (runs, inputs, event) => compareLegs(live, inputs, runs, 'checks', event).findings

test('a job skipped by a condition on the event is expected off for that event and no other', () => {
    const names = namesFor({})
    assert.deepEqual(eventFindings(skipIn(names, Object.keys(CONDITIONAL)), {}, 'push'), [])
    const pullRequest = eventFindings(skipIn(names, Object.keys(CONDITIONAL)), {}, 'pull_request')
    assert.equal(pullRequest.length, 1, pullRequest.join('\n'))
    assert.match(pullRequest[0], /job `changed-tests` ran on no runner, expected ubuntu-latest/)
    const schedule = eventFindings(skipIn(names, Object.keys(CONDITIONAL)), { 'mutate-shared-coverage': 'true' }, 'schedule')
    assert.deepEqual(schedule.map((f) => f.match(/^job `([^`]+)`/)[1]).sort(), ['mutate-coverage', 'mutate-plan'])
})

test('a conditional job that ran where its condition is false fails, naming the condition', () => {
    const findings = eventFindings(skipIn(namesFor({}), ['changed-tests', 'mutate-coverage']), {}, 'push')
    assert.equal(findings.length, 1, findings.join('\n'))
    assert.match(findings[0], /job `mutate-plan` is switched off by `inputs\.mutate && .*mutate-shards != 1\)` but ran on ubuntu-latest/)
})

test('with no event known, a conditional job may have run or have skipped itself', () => {
    const names = namesFor({})
    assert.deepEqual(eventFindings(names, {}, null), [])
    assert.deepEqual(eventFindings(skipIn(names, Object.keys(CONDITIONAL)), {}, null), [])
})

test('conditionHolds refuses an expression it does not read', () => {
    assert.throws(() => conditionHolds("inputs.mutate && contains(github.event_name, 'x')", {}, 'push'), /does not read/)
    assert.throws(() => conditionHolds('inputs.mutate && github.actor', {}, 'push'), /does not read/)
})

// Two levels of calls, read through an in-memory reader: `Outer` (gate `b`) calls b.yml, whose `Inner` (gate `c`) calls
// c.yml, whose job has no gate of its own.
const twoLevels = parseWorkflow([
    'on:', '  workflow_call:', '    inputs:', '      b:', '        default: true', '      c:', '        default: true',
    'jobs:', '  outer:', '    name: Outer', '    if: inputs.b', '    uses: ./b.yml',
].join('\n'), (ref) => ({
    './b.yml': ['jobs:', '  b-own:', '    name: B own', '    # Legs: Linux only. Fixture.', '    runs-on: ubuntu-latest',
        '  inner:', '    name: Inner', '    if: inputs.c', '    uses: ./c.yml'].join('\n'),
    './c.yml': ['jobs:', '  c-own:', '    name: C own (${{ matrix.os }})', '    # Legs: Linux only. Fixture.', '    runs-on: ${{ matrix.os }}'].join('\n'),
})[ref] ?? null)

test('calls nested two levels deep keep every enclosing call name and gate', () => {
    const c = twoLevels.jobs['c-own']
    assert.equal(c.name, 'Outer / Inner / C own (${{ matrix.os }})')
    assert.deepEqual(c.calls, ['Outer', 'Outer / Inner'])
    assert.equal(expectedRunners(c, { b: 'false', c: 'true' }), 'off', 'off through the outer call')
    assert.equal(expectedRunners(c, { b: 'true', c: 'false' }), 'off', 'off through the inner call')
    assert.deepEqual(expectedRunners(c, { b: 'true', c: 'true' }), ['ubuntu-latest'])
    const both = { b: 'true', c: 'true' }
    const ran = ['checks / Outer / B own', 'checks / Outer / Inner / C own (ubuntu-latest)']
    assert.deepEqual(compareLegs(twoLevels, both, ran).findings, [])
    const innerSkipped = ['checks / Outer / B own', { name: 'checks / Outer / Inner', conclusion: 'skipped' }]
    assert.deepEqual(compareLegs(twoLevels, { b: 'true', c: 'false' }, innerSkipped).findings, [])
    const unexpected = compareLegs(twoLevels, both, innerSkipped).findings
    assert.equal(unexpected.length, 1)
    assert.match(unexpected[0], /job `c-own` ran on no runner, expected ubuntu-latest \(missing ubuntu-latest; skipped before its matrix expanded\)/)
    assert.deepEqual(compareLegs(twoLevels, { b: 'false', c: 'true' }, [{ name: 'checks / Outer', conclusion: 'skipped' }]).findings, [])
})

test('a check run file line reads its conclusion after a tab, and a bare line reads none', () => {
    assert.deepEqual(parseNamesFile('checks / Pint (ubuntu-latest)\nchecks / Plan the mutation shards\tskipped\r\n\n'), [
        { name: 'checks / Pint (ubuntu-latest)', conclusion: null },
        { name: 'checks / Plan the mutation shards', conclusion: 'skipped' },
    ])
})

test('the command reads conclusions from a names file: 0 with them, 1 with them dropped', () => {
    const dir = mkdtempSync(join(scratch, 'names-'))
    const bare = join(dir, 'bare.txt')
    writeFileSync(bare, acRuns.map((cr) => cr.name).join('\n'))
    const base = ['--workflow', join(fixtures, 'ci-v0.20.0.yml'), '--caller', acCallerPath, '--names']
    const ok = run([...base, acNamesPath])
    assert.equal(ok.status, 0, ok.stderr)
    const bad = run([...base, bare])
    assert.equal(bad.status, 1)
    assert.match(bad.stderr, /job `mutate-plan` is switched off by `mutate` but ran on ubuntu-latest/)
})

test('a gate written after a status function is read (#165)', () => {
    const text = [
        'on:', '  workflow_call:', '    inputs:', '      vitest:', '        default: false',
        'jobs:', '  vitest:', '    name: JS', "    if: ${{ !cancelled() && inputs.vitest && (needs.pint.result == 'success' || !inputs.php-checks) }}",
        '    # Legs: Linux only. x', '    runs-on: ubuntu-latest', '',
    ].join('\n')
    const job = parseWorkflow(text).jobs.vitest
    assert.deepEqual(job.gates, ['vitest'])
    assert.equal(expectedRunners(job, { vitest: 'false' }), 'off')
})
