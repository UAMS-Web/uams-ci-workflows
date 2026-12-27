// Plans and checks the optional JavaScript mutation job of the shared chain (UAMS-Web/uams-ci-workflows#216).
//
// `plan` names the JavaScript files StrykerJS mutates: on a pull request or a push, the files under the caller's
// paths that the change adds, copies, modifies or renames; on any other event, every tracked file under them.
// `check` reads the JSON report StrykerJS wrote and fails on an unexplained survivor: a mutant that survived or that
// no test reached, an ignored mutant whose annotation gives no reason, or a line whose annotation ignores more
// mutants than the breadth limit allows.
//
// No dependencies, so the job installs nothing before it runs.

import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const JAVASCRIPT_EXTENSIONS = ['.js', '.mjs', '.cjs', '.jsx']
export const CONFIG_FILES = [
    'stryker.config.json',
    'stryker.config.js',
    'stryker.config.mjs',
    'stryker.config.cjs',
    '.stryker.conf.json',
    'stryker.conf.json',
    'stryker.conf.js',
    'stryker.conf.mjs',
    'stryker.conf.cjs',
]
export const DEFAULT_BREADTH_LIMIT = 5
// What StrykerJS 10.2.0 records for `// Stryker disable next-line <Mutator>` with no text after the colon, or with no colon.
export const DEFAULT_IGNORE_REASON = 'Ignored using a comment'
export const DEFAULT_REPORT = 'reports/mutation/mutation.json'
const ZERO_SHA = /^0+$/

/** Splits the caller's `paths` input into clean repository-relative prefixes, or throws naming the bad entry. */
export function parsePaths(raw) {
    const entries = String(raw ?? '').split(/\s+/).filter(Boolean)
    if (entries.length === 0) {
        throw new Error('the paths input names no path; name at least one directory or file, such as `src`')
    }
    return entries.map((entry) => {
        const cleaned = entry.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '')
        if (cleaned === '' || cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned) || cleaned.split('/').includes('..')) {
            throw new Error(`the path "${entry}" is not a repository-relative path inside the checkout`)
        }
        if (/[*?[\]{}!,]/.test(cleaned)) {
            throw new Error(`the path "${entry}" holds a glob or comma character; name a directory or a file, not a pattern`)
        }
        return cleaned
    })
}

/** True for a first-party JavaScript source file a mutator should change, not a test, a typing or a vendored copy. */
export function isMutable(file) {
    const normalized = file.replace(/\\/g, '/')
    const name = normalized.split('/').pop()
    if (!JAVASCRIPT_EXTENSIONS.some((extension) => name.endsWith(extension))) return false
    if (normalized.split('/').some((part) => part === 'node_modules' || part === '__tests__' || part === 'vendor')) return false
    if (/\.(test|spec)\.[cm]?jsx?$/.test(name) || /\.min\.[cm]?js$/.test(name)) return false
    return true
}

export function underPaths(file, paths) {
    const normalized = file.replace(/\\/g, '/')
    return paths.some((path) => normalized === path || normalized.startsWith(`${path}/`))
}

export function selectFiles(files, paths) {
    return [...new Set(files.map((file) => file.replace(/\\/g, '/')))]
        .filter((file) => isMutable(file) && underPaths(file, paths))
        .sort()
}

/**
 * A pull request and a push mutate the changed files, the same split the PHP job makes; anything else, and a pushed
 * commit with no parent, mutates everything the paths cover.
 */
export function runKind(eventName, baseSha) {
    const changedEvents = ['pull_request', 'pull_request_target', 'push']
    if (!changedEvents.includes(eventName)) return 'full'
    if (!baseSha || ZERO_SHA.test(baseSha)) return 'full'
    return 'changed'
}

function git(args) {
    return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

const realGit = {
    tracked: () => git(['ls-files', '-z']).split('\0').filter(Boolean),
    changed: (base, head) => git(['diff', '--name-only', '--diff-filter=ACMR', '-z', `${base}...${head}`]).split('\0').filter(Boolean),
    hasCommit: (sha) => {
        try {
            execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { stdio: 'ignore' })
            return true
        } catch {
            return false
        }
    },
}

/** Decides what to mutate. Returns `{ kind, files, run, notes }`, or throws a message for a setup error. */
export function plan(env, deps = {}) {
    const vcs = deps.git ?? realGit
    const exists = deps.exists ?? existsSync
    const paths = parsePaths(env.PATHS ?? 'src')
    const notes = []

    if (!CONFIG_FILES.some((name) => exists(name))) {
        throw new Error(
            `no Stryker configuration in the repository root (looked for ${CONFIG_FILES.join(', ')}); the caller keeps its own, naming its test runner`,
        )
    }

    let kind = runKind(env.EVENT_NAME, env.BASE_SHA)
    if (kind === 'changed' && !vcs.hasCommit(env.BASE_SHA)) {
        notes.push(`the base commit ${env.BASE_SHA} is not in the checkout, so every file under the paths is mutated`)
        kind = 'full'
    }

    const candidates = kind === 'changed' ? vcs.changed(env.BASE_SHA, env.HEAD_SHA || 'HEAD') : vcs.tracked()
    const files = selectFiles(candidates, paths)

    const comma = files.find((file) => file.includes(','))
    if (comma) {
        throw new Error(`the file "${comma}" has a comma in its name, which the mutate list cannot carry; rename it`)
    }

    if (files.length === 0) {
        if (kind === 'full') {
            throw new Error(`no tracked JavaScript file under ${paths.join(', ')}; name the directories that hold the first-party source in the paths input`)
        }
        // A misspelled or renamed path selects nothing on every pull request, which reads as a change with no JavaScript.
        const tracked = vcs.tracked()
        const unmatched = paths.filter((path) => selectFiles(tracked, [path]).length === 0)
        if (unmatched.length > 0) {
            throw new Error(`no tracked JavaScript file under ${unmatched.join(', ')}; name the directories that hold the first-party source in the paths input`)
        }
        notes.push(`the change adds or edits no JavaScript source file under ${paths.join(', ')}, so nothing is mutated`)
    }

    return { kind, files, run: files.length > 0, notes, paths }
}

const DETECTED = new Set(['Killed', 'Timeout'])
const UNDETECTED = new Set(['Survived', 'NoCoverage'])
// StrykerJS could not run a mutant with one of these, so it says nothing about the tests.
const INVALID = new Set(['RuntimeError', 'CompileError'])

/** Reads a Stryker mutation-testing-report-schema document and returns what the job reports and fails on. */
export function checkReport(report, options = {}) {
    const breadthLimit = options.breadthLimit ?? DEFAULT_BREADTH_LIMIT
    const counts = {}
    const survivors = []
    const unreasoned = []
    const ignoredPerLine = new Map()
    let total = 0

    for (const [file, data] of Object.entries(report?.files ?? {})) {
        for (const mutant of data.mutants ?? []) {
            total += 1
            counts[mutant.status] = (counts[mutant.status] ?? 0) + 1
            const line = mutant.location?.start?.line ?? 0
            const where = { file, line, mutator: mutant.mutatorName, replacement: mutant.replacement ?? '' }
            if (UNDETECTED.has(mutant.status)) {
                survivors.push({ ...where, status: mutant.status })
            } else if (mutant.status === 'Pending') {
                survivors.push({ ...where, status: 'Pending' })
            } else if (mutant.status === 'Ignored') {
                const reason = String(mutant.statusReason ?? '').trim()
                if (reason === '' || reason === DEFAULT_IGNORE_REASON) unreasoned.push(where)
                const key = `${file}:${line}`
                ignoredPerLine.set(key, (ignoredPerLine.get(key) ?? 0) + 1)
            }
        }
    }

    const broad = [...ignoredPerLine.entries()]
        .filter(([, count]) => count > breadthLimit)
        .map(([key, count]) => ({ key, count }))
    const detected = Object.entries(counts).filter(([status]) => DETECTED.has(status)).reduce((sum, [, n]) => sum + n, 0)
    const undetected = Object.entries(counts).filter(([status]) => UNDETECTED.has(status)).reduce((sum, [, n]) => sum + n, 0)
    const score = detected + undetected === 0 ? null : (detected / (detected + undetected)) * 100

    const invalid = Object.entries(counts).filter(([status]) => INVALID.has(status)).reduce((sum, [, n]) => sum + n, 0)

    const failures = []
    if (total > 0 && invalid === total) {
        failures.push(`every one of the ${total} mutants ended in a runtime or compile error, so no test was measured: read the StrykerJS output above`)
    }
    for (const s of survivors) {
        failures.push(`${s.file}:${s.line} ${s.status} ${s.mutator}${s.replacement ? ` -> ${s.replacement}` : ''}: kill it with a test, remove the code, or annotate it with \`// Stryker disable next-line ${s.mutator}: <reason>\``)
    }
    for (const u of unreasoned) {
        failures.push(`${u.file}:${u.line} ignored ${u.mutator} with no reason: write the reason after the colon in the annotation`)
    }
    for (const b of broad) {
        failures.push(`${b.key} ignores ${b.count} mutants, over the limit of ${breadthLimit}: narrow the annotation to the mutator it explains`)
    }

    return { total, counts, score, survivors, unreasoned, broad, failures }
}

function table(result, kind, files) {
    const lines = [
        '## JavaScript mutation',
        '',
        `Run: ${kind === 'changed' ? 'changed files' : 'every file under the named paths'} (${files} file${files === 1 ? '' : 's'}).`,
        '',
        '| Mutants | Killed | Timeout | Survived | No coverage | Ignored | Score |',
        '| --- | --- | --- | --- | --- | --- | --- |',
        `| ${result.total} | ${result.counts.Killed ?? 0} | ${result.counts.Timeout ?? 0} | ${result.counts.Survived ?? 0} | ${result.counts.NoCoverage ?? 0} | ${result.counts.Ignored ?? 0} | ${result.score === null ? 'n/a' : `${result.score.toFixed(2)}%`} |`,
    ]
    if (result.failures.length > 0) {
        lines.push('', '### Unexplained survivors', '', ...result.failures.map((failure) => `- ${failure}`))
    }
    return `${lines.join('\n')}\n`
}

function setOutput(env, name, value) {
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`)
}

function summarize(env, text) {
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text)
}

export function main(mode, env, deps = {}) {
    const log = deps.log ?? ((line) => console.log(line))
    try {
        if (mode === 'plan') {
            const result = plan(env, deps)
            for (const note of result.notes) log(`::notice::${note}`)
            log(`${result.kind === 'changed' ? 'Changed' : 'All'} JavaScript files to mutate (${result.files.length}):`)
            for (const file of result.files) log(`  ${file}`)
            setOutput(env, 'run', String(result.run))
            setOutput(env, 'kind', result.kind)
            setOutput(env, 'count', String(result.files.length))
            setOutput(env, 'files', result.files.join(','))
            return 0
        }
        if (mode === 'check') {
            const read = deps.readFile ?? ((path) => readFileSync(path, 'utf8'))
            const reportPath = env.REPORT || DEFAULT_REPORT
            let report
            try {
                report = JSON.parse(read(reportPath))
            } catch (error) {
                throw new Error(`could not read the Stryker report at ${reportPath}: ${error.message}`)
            }
            const limit = env.BREADTH_LIMIT ? Number(env.BREADTH_LIMIT) : DEFAULT_BREADTH_LIMIT
            if (!Number.isInteger(limit) || limit < 0) throw new Error(`the breadth limit "${env.BREADTH_LIMIT}" is not a count`)
            const result = checkReport(report, { breadthLimit: limit })
            const kind = env.KIND === 'changed' ? 'changed' : 'full'
            if (result.total === 0) {
                const message = 'the run created no mutants'
                if (kind === 'full') throw new Error(`${message}; the named paths hold no code a mutator changes, or the Stryker configuration mutates something else`)
                log(`::notice::${message} for the changed files`)
            }
            summarize(env, table(result, kind, Number(env.COUNT ?? 0)))
            log(`Mutants ${result.total}, killed ${result.counts.Killed ?? 0}, timeout ${result.counts.Timeout ?? 0}, survived ${result.counts.Survived ?? 0}, no coverage ${result.counts.NoCoverage ?? 0}, ignored ${result.counts.Ignored ?? 0}, score ${result.score === null ? 'n/a' : `${result.score.toFixed(2)}%`}.`)
            for (const failure of result.failures) log(`::error::${failure}`)
            return result.failures.length === 0 ? 0 : 1
        }
        throw new Error(`unknown mode "${mode}"; use plan or check`)
    } catch (error) {
        log(`::error::${error.message}`)
        return 1
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exitCode = main(process.argv[2], process.env)
}
