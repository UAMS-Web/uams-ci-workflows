// The steps of `.github/workflows/release-bump.yml` (UAMS-Web/uams-ci-workflows#214). When an organization Composer
// package publishes a release, `plan` waits for the version to reach Packagist, finds every non-archived repository that
// requires the package, and decides what each one needs. `apply` runs in one consumer's checkout: it rewrites the
// constraint, runs `composer update <package>` for that package alone, checks that the lock moved only that package and
// its own dependencies, then files the issue and opens the pull request. Either mode then closes the workflow's own open
// issue and pull request for an earlier release of the package in that consumer.
//
// A consumer that cannot be moved safely gets an issue that says why and no pull request. Nothing here merges.
// No dependencies: Node's own `fetch` and `child_process`.

import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const PACKAGIST = 'https://repo.packagist.org'
const DEFAULT_PHP = '8.4'

// ---------------------------------------------------------------- versions and constraints

/** `[major, minor, patch]` of `1.2.3` or `v1.2.3`, or null for anything else (a pre-release suffix included). */
export function parseVersion(text) {
    const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(text).trim())
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

export const formatVersion = (v) => v.join('.')

export function compareVersions(a, b) {
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
    return 0
}

/** A version written with one to three numbers (`0.4`, `1`), the missing ones read as zero. */
function parseLoose(text) {
    const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(text.trim())
    return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null
}

/** A release tag is a pre-release when the event says so or the tag carries a suffix such as `-beta.1`. */
export const isPrerelease = (tag, flag) => flag === true || flag === 'true' || parseVersion(tag) === null

/** Whether moving a caret or exact pin from `floor` to `release` leaves the range the caret allowed. */
function crossesCaret(floor, release) {
    if (floor[0] !== release[0]) return true
    return floor[0] === 0 && floor[1] !== release[1]
}

/**
 * What one constraint needs for `release`.
 *   { kind: 'skip', reason }                 nothing to do
 *   { kind: 'bump', constraint, crossing }   the rewritten constraint; `crossing` names a minor or major crossing
 *   { kind: 'issue-only', reason }           a constraint this cannot rewrite safely
 */
export function rewriteConstraint(constraint, release) {
    const rel = parseVersion(release)
    if (rel === null) throw new Error(`the release \`${release}\` is not a version of the form major.minor.patch`)
    const text = String(constraint).trim()
    const crossingWord = (floor) => (crossesCaret(floor, rel) ? (floor[0] === rel[0] ? 'minor' : 'major') : null)

    if (text === '*') return { kind: 'skip', reason: 'the constraint accepts every version' }

    let m = /^\^\s*(.+)$/.exec(text)
    if (m) {
        const floor = parseLoose(m[1])
        if (floor === null) return { kind: 'issue-only', reason: `the caret constraint \`${text}\` is not a plain version` }
        if (compareVersions(floor, rel) >= 0) return { kind: 'skip', reason: 'the constraint is already at or above the release' }
        return { kind: 'bump', constraint: `^${formatVersion(rel)}`, crossing: crossingWord(floor) }
    }

    m = /^>=\s*(\d+(?:\.\d+){0,2})((?:[\s,]+<\s*v?\d+(?:\.\d+){0,2})?)$/.exec(text)
    if (m) {
        const floor = parseLoose(m[1])
        if (compareVersions(floor, rel) >= 0) return { kind: 'skip', reason: 'the constraint is already at or above the release' }
        const upper = /<\s*v?(\d+(?:\.\d+){0,2})/.exec(m[2])
        if (upper && compareVersions(rel, parseLoose(upper[1])) >= 0) {
            return { kind: 'issue-only', reason: `the release is outside the upper bound of \`${text}\`` }
        }
        return { kind: 'bump', constraint: `>=${formatVersion(rel)}${m[2]}`, crossing: null }
    }

    m = /^=?\s*v?(\d+\.\d+\.\d+)$/.exec(text)
    if (m) {
        const pin = parseVersion(m[1])
        if (compareVersions(pin, rel) >= 0) return { kind: 'skip', reason: 'the pin is already at or above the release' }
        return { kind: 'bump', constraint: formatVersion(rel), crossing: crossingWord(pin) }
    }

    if (/^(dev-|@dev)/.test(text) || /-dev$/.test(text)) return { kind: 'skip', reason: 'the constraint tracks a branch, not a release' }
    return { kind: 'issue-only', reason: `the constraint \`${text}\` is not a shape this workflow rewrites` }
}

/** Where `composer.json` requires `pkg`: `{ section, constraint }`, or null. `require` is read before `require-dev`. */
export function findRequirement(composer, pkg) {
    for (const section of ['require', 'require-dev']) {
        const value = composer?.[section]?.[pkg]
        if (typeof value === 'string') return { section, constraint: value }
    }
    return null
}

/** The text of `composer.json` with the one constraint replaced, every other byte as it was. Throws unless exactly one matches. */
export function replaceConstraint(text, pkg, from, to) {
    const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp(`("${escape(pkg)}"\\s*:\\s*)"${escape(from)}"`, 'g')
    const hits = text.match(pattern) ?? []
    if (hits.length !== 1) throw new Error(`composer.json holds ${hits.length} entries for \`${pkg}\` at \`${from}\`; expected exactly one`)
    return text.replace(pattern, `$1"${to.replace(/\$/g, '$$$$')}"`)
}

/** The PHP minor a consumer installs: `config.platform.php` read as the chain reads it, else the default. */
export function phpMinor(composer) {
    const pin = composer?.config?.platform?.php
    if (pin === undefined || pin === null || pin === '') return DEFAULT_PHP
    const m = /^(\d+\.\d+)(\.\d+)*$/.exec(String(pin))
    if (!m) throw new Error(`config.platform.php is '${pin}', which is not a version of the form major.minor or major.minor.patch`)
    return m[1]
}

// ---------------------------------------------------------------- the lock

const lockPackages = (lock) => new Map([...(lock?.packages ?? []), ...(lock?.['packages-dev'] ?? [])].map((p) => [p.name, p]))
const isPlatform = (name) => name === 'php' || name.startsWith('ext-') || name.startsWith('lib-') || name === 'composer-plugin-api'

/** The package and everything it requires, transitively, as the lock resolved it. */
export function dependencyClosure(lock, pkg) {
    const all = lockPackages(lock)
    const seen = new Set()
    const walk = (name) => {
        if (seen.has(name) || isPlatform(name)) return
        seen.add(name)
        for (const dep of Object.keys(all.get(name)?.require ?? {})) walk(dep)
    }
    walk(pkg)
    return seen
}

/**
 * What changed between two locks. `unexpected` is every added, removed or moved package outside `pkg` and the packages
 * `pkg` requires in the new lock. A lock whose `content-hash` alone moved is not a change to a package.
 */
export function lockChanges(before, after, pkg) {
    const a = lockPackages(before)
    const b = lockPackages(after)
    const changed = []
    for (const name of new Set([...a.keys(), ...b.keys()])) {
        const was = a.get(name)?.version ?? null
        const now = b.get(name)?.version ?? null
        if (was !== now) changed.push({ name, from: was, to: now })
    }
    changed.sort((x, y) => x.name.localeCompare(y.name))
    const allowed = dependencyClosure(after, pkg)
    return { changed, unexpected: changed.filter((c) => !allowed.has(c.name)) }
}

/** A package whose release is moved by rebuilding `patches.lock.json`, by its name. */
const isPatchesPackage = (name) => (name.split('/')[1] ?? '').startsWith('patches-')

const UNREADABLE_PATCHES = '`patches.lock.json` could not be read, so what the update would do to it is not known'

/**
 * Why the update from `before` to `after` may change the consumer's `patches.lock.json`, or null. It may when a package
 * the update moves is patched, supplies a listed patch, declares patches of its own, or is a `patches-*` package.
 * A file this cannot read is a reason too.
 */
export function patchesReason(text, before, after, changed) {
    let patches
    try {
        patches = JSON.parse(text)?.patches
    } catch {
        return UNREADABLE_PATCHES
    }
    // `composer-patches` writes an empty list as `[]` and a filled one as an object keyed by the patched package.
    if (!patches || typeof patches !== 'object' || (Array.isArray(patches) && patches.length > 0)) return UNREADABLE_PATCHES
    const entries = Object.values(patches).flat()
    if (entries.some((e) => typeof e?.url !== 'string')) return UNREADABLE_PATCHES

    const was = lockPackages(before)
    const now = lockPackages(after)
    const declares = (name) => [was.get(name), now.get(name)].some((p) => Object.keys(p?.extra?.patches ?? {}).length > 0)
    const supplies = (name) => {
        const path = new RegExp(`(^|/)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`)
        return entries.some((e) => path.test(e.url))
    }
    const affected = changed.map((c) => c.name).filter((name) => Object.hasOwn(patches, name) || isPatchesPackage(name) || declares(name) || supplies(name))
    if (affected.length === 0) return null
    return `the update moves ${affected.map((n) => `\`${n}\``).join(', ')}, which is patched or supplies patches, so \`patches.lock.json\` may need rebuilding, which this workflow does not do`
}

/**
 * Why a `statamic/cms` move rules out a pull request, or null. A rule in the consumer's `composer.json` is already
 * enforced by Composer; without one, only a patch release may come along.
 */
export function statamicReason(changed) {
    const cms = changed.find((c) => c.name === 'statamic/cms')
    if (!cms) return null
    const from = parseVersion(cms.from ?? '')
    const to = parseVersion(cms.to ?? '')
    if (from && to && from[0] === to[0] && from[1] === to[1]) return null
    return `the update would also move \`statamic/cms\` from ${cms.from ?? 'not installed'} to ${cms.to ?? 'removed'}, and only a patch release of it may come along with another package`
}

// ---------------------------------------------------------------- text of the issue and the pull request

const cleanVersion = (tag) => formatVersion(parseVersion(tag))

export const branchName = (pkg, tag) => `bump/${pkg}-${cleanVersion(tag)}`
export const issueTitle = (pkg, tag) => `Move \`${pkg}\` to ${cleanVersion(tag)}`

function crossingSentence(crossing, pkg, tag) {
    if (!crossing) return ''
    return `\n\nThe move crosses a ${crossing} version of \`${pkg}\`: the old constraint did not allow ${cleanVersion(tag)}, so the new one is a caret on the new ${crossing === 'minor' ? 'minor' : 'major'} line.`
}

/** The issue body. `plan.reason` is set for a consumer that gets no pull request. */
export function issueBody({ pkg, tag, releaseUrl, section, from, to, crossing, reason }) {
    const lines = [
        `Move \`${pkg}\` to ${cleanVersion(tag)}, the release [${tag}](${releaseUrl}), in this repository.`,
        '',
        '## Why',
        '',
        `\`${pkg}\` ${cleanVersion(tag)} is published. This repository requires it in \`${section}\` as \`${from}\`.${crossingSentence(crossing, pkg, tag)}`,
        '',
        '## Approach',
        '',
        reason
            ? `A pull request was not opened: ${reason}. The constraint is moved by hand, with \`composer update ${pkg}\` and a read of the lock diff.`
            : `Raise the constraint to \`${to}\` and run \`composer update ${pkg}\`, so the lock moves only that package and its own dependencies.`,
        '',
        '## Acceptance criteria',
        '',
        `- [ ] \`composer.json\` allows \`${pkg}\` ${cleanVersion(tag)}, and \`composer.lock\` resolves it to that version.`,
        '- [ ] The lock diff touches only that package and its own dependencies.',
    ]
    return lines.join('\n') + '\n'
}

export const pullRequestTitle = issueTitle

export function pullRequestBody({ pkg, tag, releaseUrl, issue, from, to, crossing, changed }) {
    const rows = changed.map((c) => `- \`${c.name}\`: ${c.from ?? 'not installed'} to ${c.to ?? 'removed'}`)
    return [
        `Closes #${issue}.`,
        '',
        `Moves \`${pkg}\` from \`${from}\` to \`${to}\` for the release [${tag}](${releaseUrl}).${crossingSentence(crossing, pkg, tag)}`,
        '',
        '## Approach',
        '',
        `\`composer update ${pkg}\` was run on its own, so the lock moved only the packages below:`,
        '',
        ...rows,
        '',
        '## Test plan',
        '',
        'Run on the local environment.',
        '',
        `- [ ] The release notes of \`${pkg}\` ${cleanVersion(tag)} were read for anything that changes how this repository uses it.`,
        '',
    ].join('\n')
}

// ---------------------------------------------------------------- the API

class HttpError extends Error {
    constructor(method, path, status, message) {
        super(`${method} ${path} answered ${status}: ${message}`)
        this.status = status
    }
}

function client(env, { fetch, sleep }) {
    const api = env.GITHUB_API_URL || 'https://api.github.com'
    const request = async (method, path, body) => {
        // A write is never repeated: a second one could file a second issue or pull request.
        const attempts = method === 'GET' ? 4 : 1
        for (let attempt = 1; ; attempt++) {
            let response
            let text
            try {
                response = await fetch(path.startsWith('http') ? path : `${api}${path}`, {
                    method,
                    headers: {
                        accept: 'application/vnd.github+json',
                        authorization: `Bearer ${env.GH_TOKEN}`,
                        'x-github-api-version': '2022-11-28',
                        'user-agent': 'uams-ci-workflows-release-bump',
                    },
                    body: body === undefined ? undefined : JSON.stringify(body),
                })
                text = await response.text()
            } catch (error) {
                if (attempt < attempts) {
                    await sleep(2000 * attempt)
                    continue
                }
                throw new HttpError(method, path, 'no response', error.message)
            }
            if (response.status >= 500 && attempt < attempts) {
                await sleep(2000 * attempt)
                continue
            }
            // Only a read may find nothing. A write answered with 404 wrote nothing: the App cannot reach the repository.
            if (!response.ok && !(method === 'GET' && response.status === 404)) {
                throw new HttpError(method, path, response.status, text.slice(0, 300))
            }
            return { status: response.status, json: text ? JSON.parse(text) : null }
        }
    }
    const get = async (path) => (await request('GET', path)).json
    /** Every item of a list endpoint, read to the end; a short page ends it. */
    const list = async (path) => {
        const out = []
        for (let page = 1; page <= 50; page++) {
            const items = (await get(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)) ?? []
            out.push(...items)
            if (items.length < 100) return out
        }
        throw new Error(`${path} has more than 5000 items; stopped reading`)
    }
    const send = async (method, path, body) => (await request(method, path, body)).json
    return { get, list, send, request }
}

/** The organization's repositories that can be changed: not archived, not disabled. */
export async function organizationRepositories(api, org) {
    const repos = await api.list(`/orgs/${org}/repos?type=all`)
    return repos.filter((r) => !r.archived && !r.disabled)
}

async function readComposer(api, repo) {
    const file = await api.get(`/repos/${repo.full_name}/contents/composer.json?ref=${encodeURIComponent(repo.default_branch)}`)
    if (!file || !file.content) return null
    try {
        return JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'))
    } catch (error) {
        throw new Error(`${repo.full_name} composer.json is not valid JSON: ${error.message}`)
    }
}

const NO_LOCK = 'the repository has no `composer.lock` to move'
const PATCHES_PACKAGE = 'it is a patches package, whose move means rebuilding `patches.lock.json` and applying the patches, which this workflow does not do'

/** Why the package or the files at a repository's root rule out a pull request, or null. `has` answers for one file name. */
const fileReason = (has, pkg) => (!has('composer.lock') ? NO_LOCK : isPatchesPackage(pkg) ? PATCHES_PACKAGE : null)

/** The names of the files at the root of a repository's default branch. */
async function rootFiles(api, repo) {
    const entries = await api.get(`/repos/${repo.full_name}/contents/?ref=${encodeURIComponent(repo.default_branch)}`)
    if (!Array.isArray(entries)) throw new Error(`the root of ${repo.full_name} could not be listed`)
    return new Set(entries.map((e) => e.name))
}

/** An open pull request or a branch for this version, or an open issue with the title that the App opened. */
async function existing(api, repo, pkg, tag, botLogin) {
    const branch = branchName(pkg, tag)
    const ref = await api.request('GET', `/repos/${repo}/git/ref/heads/${branch}`)
    const org = repo.split('/')[0]
    const prs = await api.get(`/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${org}:${branch}`)}&per_page=100`)
    const title = issueTitle(pkg, tag)
    const issues = (await api.list(`/repos/${repo}/issues?state=open`)).filter((i) => !i.pull_request && i.title === title && (!botLogin || i.user?.login === botLogin))
    return { branch: ref.status === 200, pullRequest: (prs ?? [])[0] ?? null, issue: issues[0] ?? null }
}

// ---------------------------------------------------------------- earlier releases

/**
 * The App's own open issues and pull requests in `repo` that move `o.pkg`, each with the version it moves to. Without
 * the App's login nothing can be told apart from a person's, so there are none.
 */
async function openBumps(api, repo, o) {
    if (!o.botLogin) return { issues: [], pulls: [] }
    const prefix = `Move \`${o.pkg}\` to `
    const branch = `bump/${o.pkg}-`
    const mine = (item) => item.user?.login === o.botLogin
    const versioned = (items, start, read) => items.flatMap((item) => {
        const text = read(item)
        const version = text?.startsWith(start) ? parseVersion(text.slice(start.length)) : null
        return version === null ? [] : [{ ...item, version }]
    })
    const issues = versioned((await api.list(`/repos/${repo}/issues?state=open`)).filter((i) => !i.pull_request && mine(i)), prefix, (i) => i.title)
    const pulls = versioned((await api.list(`/repos/${repo}/pulls?state=open`)).filter((p) => mine(p) && p.head?.repo?.full_name === repo), branch, (p) => p.head?.ref)
    return { issues, pulls }
}

/** The App's open issue or pull request for a release newer than `o.tag`, or null. */
async function newerBump(api, repo, o) {
    const { issues, pulls } = await openBumps(api, repo, o)
    const release = parseVersion(o.tag)
    return [...pulls, ...issues].find((i) => compareVersions(i.version, release) > 0) ?? null
}

/** Why a release that arrives after a newer one does nothing in a repository. */
const newerReason = (newer) => `#${newer.number} is already open for ${formatVersion(newer.version)}, a newer release`

const byPerson = (item) => item.user?.type !== 'Bot'

/** Whether a person has taken an issue up: an assignee, a comment, an edit of the body, a linked branch or an open pull request of theirs. */
async function takenUp(api, repo, issue) {
    if ((issue.assignees ?? []).length > 0) return true
    if (issue.comments > 0 && (await api.list(`/repos/${repo}/issues/${issue.number}/comments`)).some(byPerson)) return true
    const [owner, name] = repo.split('/')
    const found = await api.send('POST', '/graphql', {
        query: `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){issue(number:$n){editor{__typename} linkedBranches(first:1){totalCount} closedByPullRequestsReferences(first:50,includeClosedPrs:false){totalCount nodes{author{__typename}}}}}}`,
        variables: { o: owner, r: name, n: issue.number },
    })
    const links = found?.data?.repository?.issue
    // An answer that cannot be read is not an answer of "nobody".
    if (found?.errors || !links) throw new HttpError('POST', '/graphql', 200, `the links of #${issue.number} could not be read: ${JSON.stringify(found?.errors ?? found).slice(0, 200)}`)
    const pulls = links.closedByPullRequestsReferences
    // `editor` is who last edited the body, and null for one never edited.
    return (links.editor && links.editor.__typename !== 'Bot') || links.linkedBranches.totalCount > 0 || pulls.totalCount > pulls.nodes.length || pulls.nodes.some((p) => p.author?.__typename !== 'Bot')
}

/** Whether a person has edited the body of, commented on or reviewed a pull request. Their commits are read separately. */
async function pullTakenUp(api, repo, number) {
    for (const path of [`issues/${number}/comments`, `pulls/${number}/comments`, `pulls/${number}/reviews`]) {
        if ((await api.list(`/repos/${repo}/${path}`)).some(byPerson)) return true
    }
    const [owner, name] = repo.split('/')
    const found = await api.send('POST', '/graphql', {
        query: `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){editor{__typename}}}}`,
        variables: { o: owner, r: name, n: number },
    })
    const pull = found?.data?.repository?.pullRequest
    if (found?.errors || !pull) throw new HttpError('POST', '/graphql', 200, `the editor of #${number} could not be read: ${JSON.stringify(found?.errors ?? found).slice(0, 200)}`)
    // Ticking a box in the body is an edit, and often the first sign that someone is on it.
    return Boolean(pull.editor) && pull.editor.__typename !== 'Bot'
}

/** GitHub lists no more than this many of a pull request's commits, so a list this long may be incomplete. */
const COMMIT_LIMIT = 250

/**
 * What a release `o.tag` does with the App's open issues and pull requests for older releases: `pulls` and `issues` are
 * closed. With `issuesOnly`, where the release has no pull request by design, no pull request is closed, and neither is
 * the issue of one that is open. A pull request holding a commit the workflow did not make is `kept`, and so is its issue. An issue a person
 * has taken up is `taken`, and so is the pull request for the same release. Nothing is returned when a newer release's
 * issue or pull request is open.
 */
async function superseded(api, repo, o, { issuesOnly = false } = {}) {
    const none = { pulls: [], issues: [], kept: [], taken: [] }
    const { issues, pulls } = await openBumps(api, repo, o)
    const release = parseVersion(o.tag)
    if ([...issues, ...pulls].some((i) => compareVersions(i.version, release) > 0)) return none

    const older = (i) => compareVersions(i.version, release) < 0
    const taken = []
    for (const issue of issues.filter(older)) if (await takenUp(api, repo, issue)) taken.push(issue)
    const versions = (items) => new Set(items.map((i) => formatVersion(i.version)))
    const kept = []
    const closable = []
    for (const pull of pulls.filter(older)) {
        const commits = await api.list(`/repos/${repo}/pulls/${pull.number}/commits`)
        const others = commits.length >= COMMIT_LIMIT || commits.some((c) => c.commit?.author?.email !== o.gitEmail || c.commit?.committer?.email !== o.gitEmail)
        if (others) kept.push(pull)
        else if (versions(taken).has(formatVersion(pull.version))) continue
        else if (await pullTakenUp(api, repo, pull.number)) {
            // Its issue is the one told; a pull request without one is told itself.
            const its = issues.filter((i) => formatVersion(i.version) === formatVersion(pull.version))
            taken.push(...(its.length ? its : [pull]))
        } else if (!issuesOnly) closable.push(pull)
    }
    const held = new Set([...versions(kept), ...versions(taken), ...(issuesOnly ? versions(pulls) : [])])
    return { pulls: closable, issues: issues.filter((i) => older(i) && !held.has(formatVersion(i.version))), kept, taken }
}

const numbers = (items) => items.map((i) => `#${i.number}`).join(', ')

const leftOpen = (verb, { kept, taken }) => [
    kept.length ? `${verb} ${numbers(kept)} open, which holds commits by someone else` : '',
    taken.length ? `${verb} ${numbers(taken)} open, which someone has taken up` : '',
]

/** Comments on an issue or pull request unless it already holds the comment for this release. */
async function commentOnce(api, repo, number, o, text) {
    const marker = `<!-- release-bump:superseded ${o.pkg} ${cleanVersion(o.tag)} -->`
    const comments = await api.list(`/repos/${repo}/issues/${number}/comments`)
    if (!comments.some((c) => c.body?.includes(marker))) await api.send('POST', `/repos/${repo}/issues/${number}/comments`, { body: `${text}\n\n${marker}` })
}

/**
 * Carries out what `superseded` returns, naming `replacement`, the newer issue. Safe to run again: no comment is posted
 * twice. One failure does not stop the rest. Answers with `note`, text for the run summary that is empty when there was
 * nothing, and `failed`.
 */
async function supersede(api, repo, o, replacement, warn, options) {
    let failed = false
    const attempt = async (what, action) => {
        try {
            await action()
            return true
        } catch (error) {
            if (!(error instanceof HttpError)) throw error
            failed = true
            warn(`${repo}: ${what}: ${error.message.replace(/\s+/g, ' ')}`)
            return false
        }
    }
    let found = { pulls: [], issues: [], kept: [], taken: [] }
    await attempt('earlier releases\' issues and pull requests were not read', async () => {
        found = await superseded(api, repo, o, options)
    })
    const moves = `#${replacement}, which moves \`${o.pkg}\` to ${cleanVersion(o.tag)}`
    for (const issue of found.taken) {
        await attempt(`#${issue.number} was not told of #${replacement}`, () => commentOnce(api, repo, issue.number, o, `A newer release is published: see ${moves}. This issue stays open because someone has taken it up.`))
    }
    const done = []
    const stuck = new Set()
    const close = async (item, path, change) => {
        const closed = await attempt(`#${item.number} was not closed`, async () => {
            await commentOnce(api, repo, item.number, o, `Superseded by ${moves}.`)
            await api.send('PATCH', `/repos/${repo}/${path}/${item.number}`, change)
        })
        if (closed) done.push(item)
        return closed
    }
    for (const pull of found.pulls) if (!(await close(pull, 'pulls', { state: 'closed' }))) stuck.add(formatVersion(pull.version))
    // An issue whose pull request stayed open stays with it, for the next run.
    for (const issue of found.issues) if (!stuck.has(formatVersion(issue.version))) await close(issue, 'issues', { state: 'closed', state_reason: 'not_planned' })
    return { note: [done.length ? `closed ${numbers(done)}` : '', ...leftOpen('left', found)].filter(Boolean).join('; '), failed }
}

/** The dry run's counterpart of `supersede`: the same reading, and no write. */
async function wouldSupersede(api, repo, o, options) {
    const found = await superseded(api, repo, o, options)
    const closing = [...found.pulls, ...found.issues]
    return [closing.length ? `would close ${numbers(closing)}` : '', ...leftOpen('would leave', found)].filter(Boolean).join('; ')
}

const withNote = (action, note) => (note ? `${action}; ${note}` : action)

// ---------------------------------------------------------------- Packagist

/** Polls Packagist until it lists the release, or throws once the minutes run out. */
export async function waitForPackagist(pkg, tag, { fetch, sleep, minutes, interval = 30_000 }) {
    const want = cleanVersion(tag)
    const deadline = Math.ceil((minutes * 60_000) / interval)
    let failure = ''
    for (let attempt = 1; attempt <= Math.max(deadline, 1); attempt++) {
        // A request that fails is one attempt that found nothing. The last failure is named if the minutes run out.
        try {
            const response = await fetch(`${PACKAGIST}/p2/${pkg}.json`, { headers: { 'user-agent': 'uams-ci-workflows-release-bump' } })
            failure = response.ok ? '' : ` The last request answered ${response.status}.`
            if (response.ok) {
                const versions = (await response.json()).packages?.[pkg] ?? []
                if (versions.some((v) => String(v.version).replace(/^v/, '') === want)) return attempt
            }
        } catch (error) {
            failure = ` The last request failed: ${error.message}.`
        }
        if (attempt < deadline) await sleep(interval)
    }
    throw new Error(`Packagist does not list ${pkg} ${want} after ${minutes} minutes. Check that the package's webhook or auto-update ran, then re-run the workflow.${failure}`)
}

// ---------------------------------------------------------------- the project board

/** Puts the issue on the organization's board and sets its Status. A failure is reported and does not stop the run. */
async function placeOnBoard(api, org, number, issueNodeId, status, warn) {
    try {
        const found = await api.send('POST', '/graphql', {
            query: `query($org:String!,$n:Int!){organization(login:$org){projectV2(number:$n){id field(name:"Status"){... on ProjectV2SingleSelectField{id options{id name}}}}}}`,
            variables: { org, n: number },
        })
        const project = found?.data?.organization?.projectV2
        const option = project?.field?.options?.find((o) => o.name === status)
        if (!project || !option) throw new Error(`project ${number} or its Status option "${status}" was not found: ${JSON.stringify(found?.errors ?? found).slice(0, 200)}`)
        const added = await api.send('POST', '/graphql', {
            query: `mutation($p:ID!,$c:ID!){addProjectV2ItemById(input:{projectId:$p,contentId:$c}){item{id}}}`,
            variables: { p: project.id, c: issueNodeId },
        })
        const item = added?.data?.addProjectV2ItemById?.item?.id
        if (!item) throw new Error(`the issue was not added: ${JSON.stringify(added?.errors ?? added).slice(0, 200)}`)
        const set = await api.send('POST', '/graphql', {
            query: `mutation($p:ID!,$i:ID!,$f:ID!,$o:String!){updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,fieldId:$f,value:{singleSelectOptionId:$o}}){projectV2Item{id}}}`,
            variables: { p: project.id, i: item, f: project.field.id, o: option.id },
        })
        if (set?.errors) throw new Error(JSON.stringify(set.errors).slice(0, 200))
        return true
    } catch (error) {
        warn(`The issue was filed but not placed on project ${number}: ${error.message}`)
        return false
    }
}

/** The label that puts a bump beside the other dependency updates. */
const DEPENDENCIES = 'dependencies'

async function fileIssue(api, o, repo, body, warn) {
    const file = (labels) => api.send('POST', `/repos/${repo}/issues`, { title: issueTitle(o.pkg, o.tag), body, labels, type: 'Task' })
    try {
        return await file(['afk', DEPENDENCIES])
    } catch (error) {
        // GitHub's documentation does not say what an unknown label name does. A 422 wrote nothing, so filing again
        // without the label cannot file a second issue.
        if (error.status !== 422) throw error
        warn(`${repo}: the issue was refused with the \`${DEPENDENCIES}\` label, so it is filed without it: ${error.message.replace(/\s+/g, ' ')}`)
        return file(['afk'])
    }
}

/** Labels the pull request. A refusal is a warning: the pull request is open either way. */
async function labelPullRequest(api, repo, number, warn) {
    try {
        await api.send('POST', `/repos/${repo}/issues/${number}/labels`, { labels: [DEPENDENCIES] })
    } catch (error) {
        if (!(error instanceof HttpError)) throw error
        warn(`${repo}: pull request #${number} was not labeled \`${DEPENDENCIES}\`: ${error.message.replace(/\s+/g, ' ')}`)
    }
}

// ---------------------------------------------------------------- the modes

const WOULD_OPEN = 'would file an issue and open a pull request'

const split = (text) => String(text ?? '').split(/[\s,]+/).filter(Boolean)

/**
 * `plan`: what every consumer needs. Returns `{ rows, matrix, refused, unclosed }`; `refused` names each repository whose issue GitHub refused, and `unclosed` each where an earlier item could not be closed. With `dryRun` nothing is written and the matrix is empty;
 * otherwise the issue-only consumers get their issue here and each other consumer goes to the matrix.
 */
export async function plan(o, deps) {
    const rows = []
    if (isPrerelease(o.tag, o.prerelease)) {
        return { rows, matrix: { include: [] }, skipped: `${o.tag} is a pre-release; nothing is filed` }
    }
    await waitForPackagist(o.pkg, o.tag, { fetch: deps.fetch, sleep: deps.sleep, minutes: o.packagistMinutes })
    const api = client(o.env, deps)
    const issueOnly = new Set(split(o.issueOnly).map((s) => s.toLowerCase()))
    const include = []
    const refused = []
    const unclosed = new Set()
    /** Closes, or on a dry run names, what an earlier release left in `repo`. */
    const earlier = async (repo, replacement, options) => {
        if (o.dryRun) return wouldSupersede(api, repo, o, options)
        const { note, failed } = await supersede(api, repo, o, replacement, deps.warn, options)
        if (failed) unclosed.add(repo)
        return note
    }
    for (const repo of await organizationRepositories(api, o.org)) {
        if (repo.full_name.toLowerCase() === o.self.toLowerCase()) continue
        const composer = await readComposer(api, repo)
        const need = composer && findRequirement(composer, o.pkg)
        if (!need) continue
        const verdict = rewriteConstraint(need.constraint, o.tag)
        const row = { repository: repo.full_name, section: need.section, from: need.constraint, to: verdict.constraint ?? null, action: null }
        if (verdict.kind === 'skip') {
            rows.push({ ...row, action: `skipped: ${verdict.reason}` })
            continue
        }
        const newer = await newerBump(api, repo.full_name, o)
        if (newer) {
            rows.push({ ...row, action: `skipped: ${newerReason(newer)}` })
            continue
        }
        const found = await existing(api, repo.full_name, o.pkg, o.tag, o.botLogin)
        if (found.pullRequest) {
            const note = await earlier(repo.full_name, found.issue?.number ?? found.pullRequest.number)
            rows.push({ ...row, action: withNote(`skipped: pull request #${found.pullRequest.number} is already open`, note) })
            continue
        }
        // A run that pushed the branch and then failed leaves this behind, and so does a closed pull request.
        if (found.branch) {
            const branch = branchName(o.pkg, o.tag)
            rows.push({ ...row, action: `skipped: the branch \`${branch}\` exists with no open pull request` })
            deps.warn(`${repo.full_name} was not moved: the branch ${branch} exists with no open pull request. Open one from it, or delete the branch and re-run the workflow.`)
            continue
        }
        const forced = issueOnly.has(repo.full_name.toLowerCase()) || issueOnly.has(repo.name.toLowerCase())
        let reason = verdict.kind === 'issue-only' ? verdict.reason : forced ? 'this repository is on the issue-only list, because its lock moves follow a set order' : null
        if (!reason) {
            const files = await rootFiles(api, repo)
            reason = fileReason((name) => files.has(name), o.pkg)
        }
        if (reason) {
            // A constraint that could not be rewritten is a refused pull request, which leaves the earlier items alone.
            const replaced = (number) => (verdict.kind === 'issue-only' ? '' : earlier(repo.full_name, number, { issuesOnly: true }))
            if (found.issue) {
                const note = await replaced(found.issue.number)
                rows.push({ ...row, action: withNote(`skipped: issue #${found.issue.number} is already open`, note) })
                continue
            }
            row.action = o.dryRun ? `would file an issue only: ${reason}` : 'filed an issue only'
            if (!o.dryRun) {
                const body = issueBody({ ...o, ...row, section: need.section, crossing: verdict.crossing ?? null, reason })
                let issue
                try {
                    issue = await fileIssue(api, o, repo.full_name, body, deps.warn)
                } catch (error) {
                    // One repository the App cannot write to does not hold back the others. The workflow's last job fails for it.
                    if (!(error instanceof HttpError)) throw error
                    refused.push(repo.full_name)
                    rows.push({ ...row, action: `failed: GitHub refused the issue (${error.status})` })
                    deps.warn(error.message.replace(/\s+/g, ' '))
                    continue
                }
                row.action += ` (#${issue.number})`
                await placeOnBoard(api, o.org, o.project, issue.node_id, 'Todo', deps.warn)
                row.action = withNote(row.action, await replaced(issue.number))
            } else {
                row.action = withNote(row.action, await replaced())
            }
            rows.push(row)
            continue
        }
        row.action = o.dryRun ? WOULD_OPEN : 'queued for the pull request'
        // On a live run the move step closes the earlier ones, once the new issue exists.
        if (o.dryRun) row.action = withNote(row.action, await wouldSupersede(api, repo.full_name, o))
        rows.push(row)
        include.push({
            repository: repo.full_name,
            base: repo.default_branch,
            php: phpMinor(composer),
            from: need.constraint,
            to: verdict.constraint,
            crossing: verdict.crossing ?? '',
        })
    }
    return { rows, matrix: { include: o.dryRun ? [] : include }, refused, unclosed: [...unclosed] }
}

const run = (deps, cmd, args, cwd) => deps.exec(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

/**
 * `apply`: one consumer, checked out at `o.dir` on its default branch. Returns what was done, as `{ outcome, ... }`.
 * `outcome` is `pull-request`, `issue-only` or `skipped`.
 */
export async function apply(o, deps) {
    const api = client(o.env, deps)
    const consumer = o.consumer
    const composerPath = join(o.dir, 'composer.json')
    const lockPath = join(o.dir, 'composer.lock')
    const original = readFileSync(composerPath, 'utf8')
    const lockBefore = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, 'utf8')) : null
    const details = { ...o, section: findRequirement(JSON.parse(original), o.pkg)?.section ?? 'require', from: consumer.from, to: consumer.to, crossing: consumer.crossing || null }
    const releaseUrl = o.releaseUrl

    const newer = await newerBump(api, consumer.repository, o)
    if (newer) return { outcome: 'skipped', reason: newerReason(newer) }
    const found = await existing(api, consumer.repository, o.pkg, o.tag, o.botLogin)
    const replacing = async (result, replacement, options) => {
        const { note, failed } = await supersede(api, consumer.repository, o, replacement, deps.warn, options)
        return { ...result, ...(note ? { earlier: note } : {}), ...(failed ? { unclosed: true } : {}) }
    }
    if (found.pullRequest) return replacing({ outcome: 'skipped', reason: `pull request #${found.pullRequest.number} is already open` }, found.issue?.number ?? found.pullRequest.number)
    if (found.branch) {
        const branch = branchName(o.pkg, o.tag)
        deps.warn(`${consumer.repository} was not moved: the branch ${branch} exists with no open pull request. Open one from it, or delete the branch and re-run the workflow.`)
        return { outcome: 'skipped', reason: `the branch \`${branch}\` exists with no open pull request` }
    }

    // A refused or failed pull request leaves the earlier items open: the earlier pull request is still a way to move.
    // Where this release has none by design, its issue replaces the earlier issues.
    const issueOnly = async (reason, { byDesign = false } = {}) => {
        const number = found.issue?.number ?? (await (async () => {
            const issue = await fileIssue(api, o, consumer.repository, issueBody({ ...details, tag: o.tag, pkg: o.pkg, releaseUrl, reason }), deps.warn)
            await placeOnBoard(api, o.org, o.project, issue.node_id, 'Todo', deps.warn)
            return issue.number
        })())
        const result = { outcome: 'issue-only', reason, issue: number }
        return byDesign ? replacing(result, number, { issuesOnly: true }) : result
    }

    // The plan has already read these from the default branch; the checkout may be newer.
    const blocked = fileReason((name) => existsSync(join(o.dir, name)), o.pkg)
    if (blocked) return issueOnly(blocked, { byDesign: true })

    writeFileSync(composerPath, replaceConstraint(original, o.pkg, consumer.from, consumer.to))
    try {
        run(deps, 'composer', ['update', o.pkg, '--with-dependencies', '--no-interaction', '--no-progress', '--no-install', '--no-scripts', '--no-plugins'], o.dir)
    } catch (error) {
        writeFileSync(composerPath, original)
        return issueOnly(`\`composer update ${o.pkg}\` failed: ${String(error.stderr ?? error.message).trim().split('\n').slice(-3).join(' ').slice(0, 300)}`)
    }
    const lockAfter = JSON.parse(readFileSync(lockPath, 'utf8'))
    const diff = lockChanges(lockBefore, lockAfter, o.pkg)
    const resolved = [...(lockAfter.packages ?? []), ...(lockAfter['packages-dev'] ?? [])].find((p) => p.name === o.pkg)?.version ?? null
    const resolvedVersion = resolved === null ? null : parseVersion(resolved)
    if (resolvedVersion === null || compareVersions(resolvedVersion, parseVersion(o.tag)) < 0) {
        return restore(deps, o, original, lockBefore, issueOnly, `the lock resolves \`${o.pkg}\` to ${resolved ?? 'nothing'}, not ${cleanVersion(o.tag)}`)
    }
    if (diff.unexpected.length > 0) {
        const names = diff.unexpected.map((c) => `\`${c.name}\``).join(', ')
        return restore(deps, o, original, lockBefore, issueOnly, `the update would also move ${names}, which are not \`${o.pkg}\` or its own dependencies`)
    }

    const held = statamicReason(diff.changed)
    if (held) return restore(deps, o, original, lockBefore, issueOnly, held)

    const patchesPath = join(o.dir, 'patches.lock.json')
    const patched = existsSync(patchesPath) ? patchesReason(readFileSync(patchesPath, 'utf8'), lockBefore, lockAfter, diff.changed) : null
    if (patched) return restore(deps, o, original, lockBefore, issueOnly, patched, { byDesign: true })

    const issue = found.issue ?? (await fileIssue(api, o, consumer.repository, issueBody({ ...details, tag: o.tag, pkg: o.pkg, releaseUrl, reason: null }), deps.warn))
    if (!found.issue) await placeOnBoard(api, o.org, o.project, issue.node_id, 'In Progress', deps.warn)
    const branch = branchName(o.pkg, o.tag)
    const message = `build: move \`${o.pkg}\` to ${cleanVersion(o.tag)}`
    run(deps, 'git', ['checkout', '-b', branch], o.dir)
    run(deps, 'git', ['add', 'composer.json', 'composer.lock'], o.dir)
    run(deps, 'git', ['-c', `user.name=${o.gitName}`, '-c', `user.email=${o.gitEmail}`, 'commit', '-m', message, '-m', `Closes #${issue.number}.`], o.dir)
    run(deps, 'git', ['push', 'origin', branch], o.dir)
    const pr = await api.send('POST', `/repos/${consumer.repository}/pulls`, {
        title: pullRequestTitle(o.pkg, o.tag),
        head: branch,
        base: consumer.base,
        draft: false,
        body: pullRequestBody({ ...details, pkg: o.pkg, tag: o.tag, releaseUrl, issue: issue.number, changed: diff.changed }),
    })
    await labelPullRequest(api, consumer.repository, pr.number, deps.warn)
    if (o.assignee) await api.send('POST', `/repos/${consumer.repository}/issues/${pr.number}/assignees`, { assignees: [o.assignee] })
    return replacing({ outcome: 'pull-request', issue: issue.number, pullRequest: pr.number }, issue.number)
}

async function restore(deps, o, original, lockBefore, issueOnly, reason, options) {
    writeFileSync(join(o.dir, 'composer.json'), original)
    writeFileSync(join(o.dir, 'composer.lock'), JSON.stringify(lockBefore))
    return issueOnly(reason, options)
}

// ---------------------------------------------------------------- entry point

const table = (rows) => {
    if (rows.length === 0) return 'No repository requires the package.\n'
    const cell = (s) => String(s ?? '').replace(/\|/g, '\\|')
    return [
        '| Repository | Section | Constraint | New constraint | Action |',
        '| --- | --- | --- | --- | --- |',
        ...rows.map((r) => `| ${cell(r.repository)} | ${cell(r.section)} | \`${cell(r.from)}\` | ${r.to ? `\`${cell(r.to)}\`` : ''} | ${cell(r.action)} |`),
        '',
    ].join('\n')
}

/** What a dry run cannot know, for the rows planned as a pull request. Empty when there are none. */
const dryRunNote = (rows) =>
    rows.some((r) => r.action === WOULD_OPEN)
        ? `A row that "${WOULD_OPEN}" can still end as an issue only. The move step decides that, when \`composer update\` fails, leaves the package below the release, would move other packages, or may change \`patches.lock.json\`.\n`
        : ''

export async function main(mode, env, deps) {
    const summary = (text) => env.GITHUB_STEP_SUMMARY && appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`)
    const output = (name, value) => env.GITHUB_OUTPUT && appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`)
    const o = {
        env,
        pkg: env.PACKAGE,
        tag: env.RELEASE_TAG,
        prerelease: env.PRERELEASE,
        org: env.ORGANIZATION,
        self: env.SELF_REPOSITORY || '',
        project: Number(env.PROJECT_NUMBER || 1),
        issueOnly: env.ISSUE_ONLY_REPOSITORIES,
        dryRun: env.DRY_RUN === 'true',
        packagistMinutes: Number(env.PACKAGIST_WAIT_MINUTES || 10),
        releaseUrl: env.RELEASE_URL || `https://github.com/${env.SELF_REPOSITORY}/releases/tag/${env.RELEASE_TAG}`,
        assignee: env.PULL_REQUEST_ASSIGNEE || '',
        botLogin: env.APP_SLUG ? `${env.APP_SLUG}[bot]` : '',
        gitName: env.GIT_NAME || 'github-actions[bot]',
        gitEmail: env.GIT_EMAIL || '41898282+github-actions[bot]@users.noreply.github.com',
    }
    if (!parseVersion(o.tag) && mode === 'apply') throw new Error(`the release tag \`${o.tag}\` is not a version`)
    if (mode === 'plan') {
        const result = await plan(o, deps)
        output('matrix', JSON.stringify(result.matrix))
        output('refused', (result.refused ?? []).join(' '))
        output('unclosed', (result.unclosed ?? []).join(' '))
        summary(`## Moving consumers of \`${o.pkg}\` to ${o.tag}${o.dryRun ? ' (dry run)' : ''}\n`)
        summary(result.skipped ? `${result.skipped}.` : table(result.rows))
        const note = o.dryRun ? dryRunNote(result.rows) : ''
        if (note) summary(note)
        return result
    }
    if (mode === 'apply') {
        const result = await apply({ ...o, consumer: JSON.parse(env.CONSUMER), dir: env.CONSUMER_DIR }, deps)
        summary(`### ${JSON.parse(env.CONSUMER).repository}: ${result.outcome}${result.reason ? `, ${result.reason}` : ''}${result.pullRequest ? ` (pull request #${result.pullRequest})` : ''}${result.earlier ? `; ${result.earlier}` : ''}`)
        // Everything else is done and written above; the job still ends red.
        if (result.unclosed) throw new Error('an earlier release\'s issue or pull request could not be closed; see the warnings, then re-run the workflow')
        return result
    }
    throw new Error(`unknown mode \`${mode}\`; expected plan or apply`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const deps = {
        fetch: globalThis.fetch,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        exec: execFileSync,
        warn: (m) => console.log(`::warning::${m}`),
    }
    main(process.argv[2], process.env, deps).then(
        (result) => console.log(JSON.stringify(result?.rows ? { rows: result.rows.length, queued: result.matrix.include.length } : result)),
        (error) => {
            console.log(`::error::${error.message}`)
            process.exit(1)
        },
    )
}
