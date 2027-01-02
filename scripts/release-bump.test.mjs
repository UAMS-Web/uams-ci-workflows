// Run with `node --test scripts/*.test.mjs`. Covers `.github/actions/release-bump/release-bump.mjs` against a stand-in for
// the GitHub and Packagist APIs, and the text of `.github/workflows/release-bump.yml` (UAMS-Web/uams-ci-workflows#214).
// No network call, no Composer.

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
    apply, branchName, dependencyClosure, isPrerelease, issueBody, issueTitle, lockChanges, main, patchesReason, phpMinor, plan, pullRequestBody,
    replaceConstraint, rewriteConstraint, waitForPackagist,
} from '../.github/actions/release-bump/release-bump.mjs'

// Every folder the tests make goes in here, so one hook removes them, also after a failed test (#305).
const scratch = mkdtempSync(join(tmpdir(), 'release-bump-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const workflow = readFileSync(join(root, '.github', 'workflows', 'release-bump.yml'), 'utf8').replace(/\r\n/g, '\n')
const action = readFileSync(join(root, '.github', 'actions', 'release-bump', 'action.yml'), 'utf8').replace(/\r\n/g, '\n')
const PKG = 'uams-web/aether-people'

// ---------------------------------------------------------------- constraint shapes

const bump = (constraint, release) => rewriteConstraint(constraint, release)

test('a range moves its floor and keeps its ceiling', () => {
    assert.deepEqual(bump('>=0.4.1 <1.0.0', 'v0.4.2'), { kind: 'bump', constraint: '>=0.4.2 <1.0.0', crossing: null })
    assert.deepEqual(bump('>=0.4.1,<1.0.0', 'v0.4.2'), { kind: 'bump', constraint: '>=0.4.2,<1.0.0', crossing: null })
    assert.deepEqual(bump('>=0.4', '0.4.2'), { kind: 'bump', constraint: '>=0.4.2', crossing: null })
})

test('a range whose ceiling the release reaches is an issue, not a rewrite', () => {
    const verdict = bump('>=0.4.1 <0.5.0', 'v0.5.0')
    assert.equal(verdict.kind, 'issue-only')
    assert.match(verdict.reason, /upper bound/)
})

test('a caret becomes a caret on the release', () => {
    assert.deepEqual(bump('^0.4.1', 'v0.4.2'), { kind: 'bump', constraint: '^0.4.2', crossing: null })
    assert.deepEqual(bump('^1.2.0', 'v1.3.0'), { kind: 'bump', constraint: '^1.3.0', crossing: null })
})

test('a caret on a 0.x release that crosses a minor is flagged', () => {
    assert.deepEqual(bump('^0.4.1', 'v0.5.0'), { kind: 'bump', constraint: '^0.5.0', crossing: 'minor' })
})

test('a caret that crosses a major is flagged as a major', () => {
    assert.deepEqual(bump('^1.9.0', 'v2.0.0'), { kind: 'bump', constraint: '^2.0.0', crossing: 'major' })
})

test('an exact pin moves to the release', () => {
    assert.deepEqual(bump('0.4.1', 'v0.4.2'), { kind: 'bump', constraint: '0.4.2', crossing: null })
    assert.deepEqual(bump('=0.4.1', 'v0.4.2'), { kind: 'bump', constraint: '0.4.2', crossing: null })
})

test('a constraint already at or above the release is skipped, in every shape', () => {
    for (const c of ['>=0.4.2 <1.0.0', '>=0.5.0', '^0.4.2', '^0.5.0', '0.4.2', '0.9.9', '*']) {
        assert.equal(bump(c, 'v0.4.2').kind, 'skip', c)
    }
})

test('a branch constraint is skipped and an unknown shape is an issue', () => {
    assert.equal(bump('dev-main', 'v0.4.2').kind, 'skip')
    for (const c of ['~0.4.1', '^0.4 || ^0.5', '0.4.*', '^0.4.1-beta']) assert.equal(bump(c, 'v0.4.2').kind, 'issue-only', c)
})

test('a release that is not a plain version is refused', () => {
    assert.throws(() => rewriteConstraint('^0.4.1', 'v0.5.0-beta.1'), /not a version/)
    assert.equal(isPrerelease('v0.5.0-beta.1', false), true)
    assert.equal(isPrerelease('v0.5.0', true), true)
    assert.equal(isPrerelease('v0.5.0', 'false'), false)
})

test('the control: the table above moves a real constraint, so a clean skip list means something', () => {
    assert.equal(bump('^0.4.1', 'v0.4.2').kind, 'bump')
    assert.equal(bump('^0.4.2', 'v0.4.2').kind, 'skip')
})

test('replaceConstraint changes one entry and leaves every other byte', () => {
    const text = '{\n    "require": {\n        "uams-web/aether-people": "^0.4.1",\n        "uams-web/aether-people-extra": "^0.4.1"\n    }\n}\n'
    const out = replaceConstraint(text, PKG, '^0.4.1', '^0.4.2')
    assert.equal(out, text.replace('"uams-web/aether-people": "^0.4.1"', '"uams-web/aether-people": "^0.4.2"'))
    assert.throws(() => replaceConstraint(text, PKG, '^9.9.9', '^0.4.2'), /exactly one/)
    assert.equal(replaceConstraint('{"require":{"a/b":"^1.0.0"}}', 'a/b', '^1.0.0', '$1$&'), '{"require":{"a/b":"$1$&"}}')
})

test('phpMinor reads the platform pin as the chain does', () => {
    assert.equal(phpMinor({}), '8.4')
    assert.equal(phpMinor({ config: { platform: { php: '8.3.7' } } }), '8.3')
    assert.throws(() => phpMinor({ config: { platform: { php: '8.4.x' } } }), /not a version/)
})

// ---------------------------------------------------------------- the lock

const pkgs = (...list) => ({ packages: list.map(([name, version, require = {}]) => ({ name, version, require })), 'packages-dev': [] })

test('the lock may move the package and the packages it requires, and nothing else', () => {
    const before = pkgs([PKG, '0.4.1', { 'uams-web/shared': '^1.0', php: '^8.3' }], ['uams-web/shared', '1.0.0'], ['laravel/framework', '12.0.0'])
    const ok = pkgs([PKG, '0.4.2', { 'uams-web/shared': '^1.1' }], ['uams-web/shared', '1.1.0'], ['laravel/framework', '12.0.0'])
    assert.deepEqual(lockChanges(before, ok, PKG).unexpected, [])
    assert.deepEqual(lockChanges(before, ok, PKG).changed.map((c) => c.name), [PKG, 'uams-web/shared'])
    const bad = pkgs([PKG, '0.4.2', { 'uams-web/shared': '^1.1' }], ['uams-web/shared', '1.1.0'], ['laravel/framework', '12.1.0'])
    assert.deepEqual(lockChanges(before, bad, PKG).unexpected.map((c) => c.name), ['laravel/framework'])
})

test('a package added or removed outside the closure is unexpected, and the closure is transitive', () => {
    const before = pkgs([PKG, '0.4.1'], ['x/y', '1.0.0'])
    const after = pkgs([PKG, '0.4.2', { 'a/a': '*' }], ['a/a', '1.0.0', { 'b/b': '*' }], ['b/b', '1.0.0'])
    assert.deepEqual([...dependencyClosure(after, PKG)].sort(), ['a/a', 'b/b', PKG])
    const diff = lockChanges(before, after, PKG)
    assert.deepEqual(diff.unexpected.map((c) => `${c.name}:${c.from}:${c.to}`), ['x/y:1.0.0:null'])
})

// ---------------------------------------------------------------- text

test('the issue and pull request text carries what a reader needs and nothing a rule forbids', () => {
    const base = { pkg: PKG, tag: 'v0.5.0', releaseUrl: 'https://github.com/UAMS-Web/aether-people/releases/tag/v0.5.0', section: 'require', from: '^0.4.1', to: '^0.5.0', crossing: 'minor' }
    const issue = issueBody({ ...base, reason: null })
    const noIssue = issueBody({ ...base, reason: 'the update would also move `laravel/framework`' })
    const pr = pullRequestBody({ ...base, issue: 12, changed: [{ name: PKG, from: '0.4.1', to: '0.5.0' }] })
    assert.equal(issueTitle(PKG, 'v0.5.0'), 'Move `uams-web/aether-people` to 0.5.0')
    assert.equal(branchName(PKG, 'v0.5.0'), 'bump/uams-web/aether-people-0.5.0')
    assert.match(issue, /crosses a minor version/)
    assert.match(noIssue, /A pull request was not opened: the update would also move `laravel\/framework`/)
    assert.match(pr, /^Closes #12\.$/m)
    assert.equal((pr.match(/\bCloses\b/g) ?? []).length, 1)
    for (const text of [issue, noIssue, pr]) {
        assert.doesNotMatch(text, /\u2014/)
        assert.doesNotMatch(text, /[\u{1F000}-\u{1FAFF}\u2600-\u27BF]/u)
        assert.doesNotMatch(text, /generated|Claude|session/i)
    }
    assert.match(pr, /## Test plan\n\nRun on the local environment\.\n\n- \[ \]/)
})

// ---------------------------------------------------------------- a stand-in API

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64')

/** Routes `fetch` over a table of repositories. `log` collects every write. */
function stand(over = {}) {
    const log = []
    const repos = over.repos ?? {}
    const sleeps = []
    const posted = {}
    const json = (value, status = 200) => ({ ok: status < 300, status, text: async () => (value === null ? '' : JSON.stringify(value)), json: async () => value })
    const fetch = async (url, init = {}) => {
        const method = init.method ?? 'GET'
        const path = url.replace('https://api.github.com', '')
        if (url.startsWith('https://repo.packagist.org')) {
            const calls = (over.packagistCalls = (over.packagistCalls ?? 0) + 1)
            const listed = calls > (over.packagistMisses ?? 0)
            return json({ packages: { [PKG]: listed ? [{ version: 'v0.4.2' }, { version: '0.4.1' }] : [{ version: '0.4.1' }] } })
        }
        if (path === '/graphql' && JSON.parse(init.body).query.includes('linkedBranches')) {
            const { o, r, n } = JSON.parse(init.body).variables
            const links = repos[`${o}/${r}`].links?.[n] ?? {}
            const pulls = (links.pulls ?? []).map((__typename) => ({ author: { __typename } }))
            return json({ data: { repository: { issue: { editor: links.editor ? { __typename: links.editor } : null, linkedBranches: { totalCount: links.branches ?? 0 }, closedByPullRequestsReferences: { totalCount: pulls.length, nodes: pulls } } } } })
        }
        if (path === '/graphql' && JSON.parse(init.body).query.includes('pullRequest(number:$n){editor')) {
            const { o, r, n } = JSON.parse(init.body).variables
            const editor = repos[`${o}/${r}`].pullEditors?.[n]
            return json({ data: { repository: { pullRequest: { editor: editor ? { __typename: editor } : null } } } })
        }
        if (method !== 'GET') log.push({ method, path, body: init.body ? JSON.parse(init.body) : undefined })
        if (path === '/graphql') {
            const q = JSON.parse(init.body).query
            if (q.startsWith('query')) return json({ data: { organization: { projectV2: { id: 'P', field: { id: 'F', options: [{ id: 'o1', name: 'Todo' }, { id: 'o2', name: 'In Progress' }] } } } } })
            if (q.includes('addProjectV2ItemById')) return json({ data: { addProjectV2ItemById: { item: { id: 'I' } } } })
            return json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'I' } } } })
        }
        let m = /^\/orgs\/UAMS-Web\/repos\?type=all&per_page=100&page=(\d+)$/.exec(path)
        if (m) return json(m[1] === '1' ? Object.values(repos).map((r) => r.meta) : [])
        m = /^\/repos\/(UAMS-Web\/[^/]+)\/contents\/composer\.json/.exec(path)
        if (m) return repos[m[1]].composer === undefined ? json({}, 404) : json({ content: b64(repos[m[1]].composer) })
        m = /^\/repos\/(UAMS-Web\/[^/]+)\/contents\/\?ref=main$/.exec(path)
        if (m) return json((repos[m[1]].files ?? ['composer.json', 'composer.lock']).map((name) => ({ name, type: 'file' })))
        m = /^\/repos\/(UAMS-Web\/[^/]+)\/git\/ref\/heads\//.exec(path)
        if (m) return json(null, repos[m[1]].branch ? 200 : 404)
        m = /^\/repos\/(UAMS-Web\/[^/]+)\/pulls\?/.exec(path)
        if (m) {
            // The lookup for one release's branch asks by `head`; the reading of every open one does not.
            const head = /head=([^&]+)/.exec(path)
            const pulls = repos[m[1]].pulls ?? []
            return json(head ? pulls.filter((p) => !p.head || `UAMS-Web:${p.head.ref}` === decodeURIComponent(head[1])) : /[?&]page=1$/.test(path) ? pulls : [])
        }
        m = /^\/repos\/(UAMS-Web\/[^/]+)\/pulls\/(\d+)\/commits\?per_page=100&page=(\d+)$/.exec(path)
        if (m) return json((repos[m[1]].commits?.[m[2]] ?? []).slice((m[3] - 1) * 100, m[3] * 100))
        m = /^\/repos\/(UAMS-Web\/[^/]+)\/pulls\/(\d+)\/(comments|reviews)\?per_page=100&page=1$/.exec(path)
        if (m) return json(repos[m[1]][m[3] === 'reviews' ? 'reviews' : 'reviewComments']?.[m[2]] ?? [])
        m = /^\/repos\/(UAMS-Web\/[^/]+)\/issues\/(\d+)\/comments(\?per_page=100&page=1)?$/.exec(path)
        if (m) {
            const key = `${m[1]}#${m[2]}`
            if (method === 'GET') return json([...(repos[m[1]].comments?.[m[2]] ?? []), ...(posted[key] ?? [])])
            ;(posted[key] ??= []).push({ body: JSON.parse(init.body).body, user: { type: 'Bot' } })
            return json({}, 201)
        }
        if (/^\/repos\/UAMS-Web\/[^/]+\/(issues|pulls)\/\d+$/.test(path) && method === 'PATCH') return json({}, 200)
        m = /^\/repos\/(UAMS-Web\/[^/]+)\/issues\?state=open&per_page=100&page=(\d+)$/.exec(path)
        if (m) return json(m[2] === '1' ? repos[m[1]].issues ?? [] : [])
        m = /^\/repos\/(UAMS-Web\/[^/]+)\/issues$/.exec(path)
        if (m && method === 'POST') return json({ number: 7, node_id: 'N' }, 201)
        m = /^\/repos\/(UAMS-Web\/[^/]+)\/pulls$/.exec(path)
        if (m && method === 'POST') return json({ number: 8 }, 201)
        if (/^\/repos\/UAMS-Web\/[^/]+\/issues\/8\/labels$/.test(path) && method === 'POST') return json([], 200)
        m = /^\/repos\/(UAMS-Web\/[^/]+)\/issues\/8\/assignees$/.exec(path)
        if (m && method === 'POST') return json({}, 201)
        throw new Error(`unrouted ${method} ${path}`)
    }
    const warnings = []
    return { fetch, log, sleeps, sleep: async (ms) => sleeps.push(ms), warnings, warn: (m) => warnings.push(m) }
}

const repo = (name, composer, extra = {}) => ({ meta: { full_name: `UAMS-Web/${name}`, name, default_branch: 'main', archived: false, disabled: false }, composer, ...extra })
const options = (over = {}) => ({
    env: { GH_TOKEN: 't' }, pkg: PKG, tag: 'v0.4.2', prerelease: 'false', org: 'UAMS-Web', self: 'UAMS-Web/aether-people', project: 1,
    issueOnly: '', dryRun: false, packagistMinutes: 1, releaseUrl: 'https://github.com/UAMS-Web/aether-people/releases/tag/v0.4.2', ...over,
})
const fleet = () => ({
    'UAMS-Web/aether-people': repo('aether-people', { name: PKG }),
    'UAMS-Web/aether-seo': repo('aether-seo', { require: { [PKG]: '^0.4.1' }, config: { platform: { php: '8.3.0' } } }),
    'UAMS-Web/aether-lms': repo('aether-lms', { 'require-dev': { [PKG]: '>=0.4.1 <1.0.0' } }),
    'UAMS-Web/aether-sso': repo('aether-sso', { require: { [PKG]: '^0.4.2' } }),
    'UAMS-Web/aether-bynder': repo('aether-bynder', { require: { 'other/package': '^1.0' } }),
    'UAMS-Web/uams-statamic': repo('uams-statamic', { require: { [PKG]: '0.4.1' } }),
    'UAMS-Web/aether-bare': repo('aether-bare', undefined),
    'UAMS-Web/aether-gone': { ...repo('aether-gone', { require: { [PKG]: '^0.4.1' } }), meta: { full_name: 'UAMS-Web/aether-gone', name: 'aether-gone', default_branch: 'main', archived: true, disabled: false } },
})

test('a dry run lists every consumer with its old and new constraint, and writes nothing', async () => {
    const api = stand({ repos: fleet() })
    const result = await plan(options({ dryRun: true, issueOnly: 'uams-statamic' }), api)
    assert.deepEqual(api.log, [])
    assert.deepEqual(result.matrix, { include: [] })
    const by = Object.fromEntries(result.rows.map((r) => [r.repository, r]))
    assert.deepEqual(Object.keys(by).sort(), ['UAMS-Web/aether-lms', 'UAMS-Web/aether-seo', 'UAMS-Web/aether-sso', 'UAMS-Web/uams-statamic'])
    assert.equal(by['UAMS-Web/aether-seo'].from, '^0.4.1')
    assert.equal(by['UAMS-Web/aether-seo'].to, '^0.4.2')
    assert.equal(by['UAMS-Web/aether-lms'].to, '>=0.4.2 <1.0.0')
    assert.equal(by['UAMS-Web/aether-lms'].section, 'require-dev')
    assert.match(by['UAMS-Web/aether-sso'].action, /^skipped: .*already at or above/)
    assert.match(by['UAMS-Web/uams-statamic'].action, /^would file an issue only: .*issue-only list/)
    assert.match(by['UAMS-Web/aether-seo'].action, /^would file an issue and open a pull request/)
})

/** Consumers whose root files decide the outcome: patched, without a lock, and one of each fact's opposite. */
const byFiles = () => ({
    'UAMS-Web/aether-patched': repo('aether-patched', { require: { [PKG]: '^0.4.1' } }, { files: ['composer.json', 'composer.lock', 'patches.lock.json'] }),
    'UAMS-Web/aether-nolock': repo('aether-nolock', { require: { [PKG]: '^0.4.1' } }, { files: ['composer.json'] }),
    'UAMS-Web/aether-plain': repo('aether-plain', { require: { [PKG]: '^0.4.1' } }, { files: ['composer.json', 'composer.lock', 'patches'] }),
})

test('a dry run plans an issue only for a consumer with no lock, and a pull request for the rest, patched or not (#263, #298)', async () => {
    const api = stand({ repos: byFiles() })
    const { rows } = await plan(options({ dryRun: true }), api)
    const by = Object.fromEntries(rows.map((r) => [r.repository, r.action]))
    assert.equal(by['UAMS-Web/aether-patched'], 'would file an issue and open a pull request')
    assert.match(by['UAMS-Web/aether-nolock'], /^would file an issue only: .*no `composer\.lock`/)
    assert.equal(by['UAMS-Web/aether-plain'], 'would file an issue and open a pull request')
    assert.deepEqual(api.log, [])
})

test('a live run does what the dry run planned: one gets its issue and the other two are queued (#263)', async () => {
    const api = stand({ repos: byFiles() })
    const { matrix } = await plan(options(), api)
    assert.deepEqual(matrix.include.map((e) => e.repository), ['UAMS-Web/aether-patched', 'UAMS-Web/aether-plain'])
    const posts = api.log.filter((e) => e.path.endsWith('/issues'))
    assert.deepEqual(posts.map((e) => e.path), ['/repos/UAMS-Web/aether-nolock/issues'])
    assert.match(posts[0].body.body, /A pull request was not opened: the repository has no `composer\.lock`/)
})

test('a repository whose root cannot be listed stops the plan rather than reading as one without a lock', async () => {
    const api = stand({ repos: byFiles() })
    const fetch = (url, init) => (/contents\/\?ref=/.test(url) ? Promise.resolve({ ok: false, status: 404, text: async () => '{}' }) : api.fetch(url, init))
    await assert.rejects(plan(options({ dryRun: true }), { ...api, fetch }), /the root of UAMS-Web\/aether-patched could not be listed/)
})

test('the dry-run summary says what only the move step decides, and only when a pull request is planned (#263)', async () => {
    const summaryOf = async (repos, dryRun) => {
        const dir = mkdtempSync(join(scratch, 'summary-'))
        const file = join(dir, 'summary.md')
        const env = { GH_TOKEN: 't', PACKAGE: PKG, RELEASE_TAG: 'v0.4.2', PRERELEASE: 'false', ORGANIZATION: 'UAMS-Web', SELF_REPOSITORY: 'UAMS-Web/aether-people', DRY_RUN: String(dryRun), GITHUB_STEP_SUMMARY: file }
        await main('plan', env, stand({ repos }))
        return readFileSync(file, 'utf8')
    }
    const { 'UAMS-Web/aether-plain': plain, 'UAMS-Web/aether-patched': _patched, ...issueOnly } = byFiles()
    assert.match(await summaryOf(byFiles(), true), /can still end as an issue only\. The move step decides that, when `composer update` fails/)
    assert.doesNotMatch(await summaryOf(issueOnly, true), /move step decides/)
    assert.doesNotMatch(await summaryOf({ 'UAMS-Web/aether-plain': plain }, false), /move step decides/)
})

test('a planted pre-release produces nothing, and does not even read Packagist', async () => {
    const api = stand({ repos: fleet() })
    for (const [tag, flag] of [['v0.5.0-beta.1', 'false'], ['v0.4.2', 'true']]) {
        const result = await plan(options({ tag, prerelease: flag }), api)
        assert.deepEqual(result, { rows: [], matrix: { include: [] }, skipped: `${tag} is a pre-release; nothing is filed` })
    }
    assert.deepEqual(api.log, [])
    assert.equal(api.packagistCalls, undefined)
})

test('a live plan files the issue-only issue and queues the rest with their PHP', async () => {
    const api = stand({ repos: fleet() })
    const result = await plan(options({ issueOnly: 'UAMS-Web/uams-statamic' }), api)
    assert.deepEqual(result.matrix.include.map((e) => [e.repository, e.php, e.from, e.to]), [
        ['UAMS-Web/aether-seo', '8.3', '^0.4.1', '^0.4.2'],
        ['UAMS-Web/aether-lms', '8.4', '>=0.4.1 <1.0.0', '>=0.4.2 <1.0.0'],
    ])
    const posts = api.log.filter((e) => e.path.endsWith('/issues'))
    assert.equal(posts.length, 1)
    assert.match(posts[0].path, /uams-statamic/)
    assert.deepEqual([posts[0].body.labels, posts[0].body.type, posts[0].body.assignees], [['afk', 'dependencies'], 'Task', undefined])
    assert.equal(api.log.filter((e) => e.path === '/graphql').length, 3)
    assert.ok(!api.log.some((e) => /merge/.test(e.path)))
})

test('a second run changes nothing: an existing branch, pull request or open issue is skipped', async () => {
    const fl = fleet()
    fl['UAMS-Web/aether-seo'].branch = true
    fl['UAMS-Web/aether-lms'].pulls = [{ number: 3 }]
    fl['UAMS-Web/uams-statamic'].issues = [{ number: 5, title: issueTitle(PKG, 'v0.4.2') }]
    const api = stand({ repos: fl })
    const result = await plan(options({ issueOnly: 'uams-statamic' }), api)
    assert.deepEqual(api.log, [])
    assert.deepEqual(result.matrix, { include: [] })
    assert.deepEqual(result.rows.map((r) => r.action.split(':')[0]), ['skipped', 'skipped', 'skipped', 'skipped'])
})

test('a branch with no open pull request is skipped with a warning that names it, and an open pull request without one', async () => {
    const fl = fleet()
    fl['UAMS-Web/aether-seo'].branch = true
    fl['UAMS-Web/aether-lms'].branch = true
    fl['UAMS-Web/aether-lms'].pulls = [{ number: 3 }]
    const api = stand({ repos: fl })
    const { rows } = await plan(options({ dryRun: true }), api)
    const action = (name) => rows.find((r) => r.repository === `UAMS-Web/${name}`).action
    assert.equal(action('aether-seo'), 'skipped: the branch `bump/uams-web/aether-people-0.4.2` exists with no open pull request')
    assert.equal(action('aether-lms'), 'skipped: pull request #3 is already open')
    assert.equal(api.warnings.length, 1)
    assert.match(api.warnings[0], /^UAMS-Web\/aether-seo was not moved: the branch bump\/uams-web\/aether-people-0\.4\.2 exists/)
})

test('a write answered with 404 fails, and never reports an issue or a pull request that does not exist', async () => {
    const missing = (api, method) => (url, init) =>
        init?.method === method && !url.endsWith('/graphql')
            ? Promise.resolve({ ok: false, status: 404, text: async () => '{"message":"Not Found"}' })
            : api.fetch(url, init)
    const planned = stand({ repos: fleet() })
    const refusal = await plan(options({ issueOnly: 'uams-statamic' }), { ...planned, fetch: missing(planned, 'POST') })
    assert.deepEqual(refusal.refused, ['UAMS-Web/uams-statamic'])
    assert.equal(refusal.rows.find((r) => r.repository === 'UAMS-Web/uams-statamic').action, 'failed: GitHub refused the issue (404)')
    assert.match(planned.warnings.join('\n'), /POST \/repos\/UAMS-Web\/uams-statamic\/issues answered 404/)
    // The other consumers still go to the matrix, and the last job of the workflow is what fails.
    assert.deepEqual(refusal.matrix.include.map((e) => e.repository), ['UAMS-Web/aether-seo', 'UAMS-Web/aether-lms'])
    assert.match(workflow, /\n  refused:\n(?:    .*\n)*?    needs: \[plan, bump\]\n    if: \$\{\{ !cancelled\(\) && \(needs\.plan\.outputs\.refused != '' \|\| needs\.plan\.outputs\.unclosed != ''\) \}\}\n/)
    assert.deepEqual((await plan(options({ issueOnly: 'uams-statamic' }), stand({ repos: fleet() }))).refused, [])

    const after = pkgs([PKG, '0.4.2', { 'uams-web/shared': '^1.1' }], ['uams-web/shared', '1.1.0'], ['laravel/framework', '12.0.0'])
    const dir = consumerDir({ lock: LOCK_BEFORE, composer: COMPOSER })
    const api = stand({ repos: { 'UAMS-Web/aether-seo': repo('aether-seo', {}, { issues: [{ number: 41, title: issueTitle(PKG, 'v0.4.2') }] }) } })
    const t = tools(dir, { lockAfter: after })
    await assert.rejects(apply({ ...options(), consumer: ENTRY, dir, assignee: '', gitName: 'b', gitEmail: 'b@e.test' }, { ...api, fetch: missing(api, 'POST'), exec: t.exec }), /POST \/repos\/UAMS-Web\/aether-seo\/pulls answered 404/)
})

test('Packagist is polled until it lists the release, and the failure says what to check', async () => {
    const api = stand({ repos: {}, packagistMisses: 2 })
    assert.equal(await waitForPackagist(PKG, 'v0.4.2', { fetch: api.fetch, sleep: api.sleep, minutes: 5 }), 3)
    assert.deepEqual(api.sleeps, [30_000, 30_000])
    const never = stand({ repos: {}, packagistMisses: 99 })
    await assert.rejects(waitForPackagist(PKG, 'v0.4.2', { fetch: never.fetch, sleep: never.sleep, minutes: 2 }), /does not list uams-web\/aether-people 0\.4\.2 after 2 minutes/)
})

test('a Packagist request that fails is one attempt, and the last failure is named when the minutes run out', async () => {
    const api = stand({ repos: {} })
    let calls = 0
    const once = async (url, init) => {
        if (++calls === 1) throw new TypeError('fetch failed')
        return api.fetch(url, init)
    }
    assert.equal(await waitForPackagist(PKG, 'v0.4.2', { fetch: once, sleep: api.sleep, minutes: 5 }), 2)
    const down = async () => { throw new TypeError('fetch failed') }
    await assert.rejects(waitForPackagist(PKG, 'v0.4.2', { fetch: down, sleep: api.sleep, minutes: 1 }), /does not list .* The last request failed: fetch failed\.$/)
    const busy = async () => ({ ok: false, status: 503 })
    await assert.rejects(waitForPackagist(PKG, 'v0.4.2', { fetch: busy, sleep: api.sleep, minutes: 1 }), /The last request answered 503\.$/)
})

// ---------------------------------------------------------------- apply

/** A checked-out consumer in a scratch directory, with `composer` and `git` stood in for. */
function consumerDir({ lock, composer, patches = false }) {
    const dir = mkdtempSync(join(scratch, 'consumer-'))
    writeFileSync(join(dir, 'composer.json'), composer)
    if (lock) writeFileSync(join(dir, 'composer.lock'), JSON.stringify(lock))
    if (patches) writeFileSync(join(dir, 'patches.lock.json'), typeof patches === 'string' ? patches : '{}')
    return dir
}
const COMPOSER = '{\n    "require": {\n        "uams-web/aether-people": "^0.4.1"\n    }\n}\n'
const ENTRY = { repository: 'UAMS-Web/aether-seo', base: 'main', php: '8.4', from: '^0.4.1', to: '^0.4.2', crossing: '' }
const LOCK_BEFORE = pkgs([PKG, '0.4.1', { 'uams-web/shared': '^1.0' }], ['uams-web/shared', '1.0.0'], ['laravel/framework', '12.0.0'])

/** `composer update` stand-in: writes `lockAfter` to the checkout, or throws. */
function tools(dir, { lockAfter, fail }) {
    const calls = []
    return {
        calls,
        exec(cmd, args, opts) {
            calls.push([cmd, ...args].join(' '))
            if (cmd === 'composer') {
                if (fail) throw Object.assign(new Error('failed'), { stderr: `${fail}\n` })
                writeFileSync(join(dir, 'composer.lock'), JSON.stringify(lockAfter))
            }
            return ''
        },
    }
}

async function runApply({ lockAfter, fail, patches, lock = LOCK_BEFORE, over = {}, repos }) {
    const dir = consumerDir({ lock, composer: COMPOSER, patches })
    const api = stand({ repos: repos ?? { 'UAMS-Web/aether-seo': repo('aether-seo', {}) } })
    const t = tools(dir, { lockAfter, fail })
    const result = await apply({ ...options(over), consumer: ENTRY, dir, assignee: 'joshdaugherty', gitName: 'bot', gitEmail: 'bot@example.test' }, { ...api, exec: t.exec })
    return { result, api, t, dir }
}

test('a clean update commits, pushes, files the issue and opens a ready pull request that closes it', async () => {
    const after = pkgs([PKG, '0.4.2', { 'uams-web/shared': '^1.1' }], ['uams-web/shared', '1.1.0'], ['laravel/framework', '12.0.0'])
    const { result, api, t, dir } = await runApply({ lockAfter: after })
    assert.deepEqual(result, { outcome: 'pull-request', issue: 7, pullRequest: 8 })
    assert.equal(readFileSync(join(dir, 'composer.json'), 'utf8'), COMPOSER.replace('^0.4.1', '^0.4.2'))
    assert.match(t.calls[0], /^composer update uams-web\/aether-people --with-dependencies .*--no-install/)
    assert.ok(t.calls.some((c) => c === 'git checkout -b bump/uams-web/aether-people-0.4.2'))
    assert.ok(t.calls.some((c) => c === 'git add composer.json composer.lock'))
    assert.ok(t.calls.some((c) => /^git .*commit -m build: move `uams-web\/aether-people` to 0\.4\.2 -m Closes #7\.$/.test(c)))
    assert.ok(t.calls.some((c) => c === 'git push origin bump/uams-web/aether-people-0.4.2'))
    const pr = api.log.find((e) => e.path.endsWith('/pulls'))
    assert.deepEqual([pr.body.draft, pr.body.head, pr.body.base], [false, 'bump/uams-web/aether-people-0.4.2', 'main'])
    assert.match(pr.body.body, /^Closes #7\.$/m)
    assert.match(pr.body.body, /`uams-web\/shared`: 1\.0\.0 to 1\.1\.0/)
    assert.ok(api.log.some((e) => e.path.endsWith('/issues/8/assignees')))
    assert.ok(!api.log.some((e) => /merge/.test(e.path)))
})

test('an update that moves another package gets an issue and no pull request, and the checkout is restored', async () => {
    const after = pkgs([PKG, '0.4.2', { 'uams-web/shared': '^1.1' }], ['uams-web/shared', '1.1.0'], ['laravel/framework', '12.1.0'])
    const { result, api, t, dir } = await runApply({ lockAfter: after })
    assert.equal(result.outcome, 'issue-only')
    assert.match(result.reason, /`laravel\/framework`/)
    assert.ok(!api.log.some((e) => e.path.endsWith('/pulls')))
    assert.ok(!t.calls.some((c) => c.startsWith('git ')))
    assert.equal(readFileSync(join(dir, 'composer.json'), 'utf8'), COMPOSER)
    const issue = api.log.find((e) => e.path.endsWith('/issues'))
    assert.match(issue.body.body, /A pull request was not opened: the update would also move `laravel\/framework`/)
    assert.equal(api.log.filter((e) => e.path === '/graphql').length, 3)
})

test('a composer failure, a missing lock and an unreadable patches lock each end in an issue and no pull request', async () => {
    const failed = await runApply({ fail: 'Your requirements could not be resolved to an installable set of packages.' })
    assert.equal(failed.result.outcome, 'issue-only')
    assert.match(failed.result.reason, /composer update uams-web\/aether-people` failed: .*could not be resolved/)
    assert.equal(readFileSync(join(failed.dir, 'composer.json'), 'utf8'), COMPOSER)
    const noLock = await runApply({ lock: null, lockAfter: LOCK_BEFORE })
    assert.match(noLock.result.reason, /no `composer\.lock`/)
    const patched = await runApply({ patches: true, lockAfter: pkgs([PKG, '0.4.2'], ['uams-web/shared', '1.0.0'], ['laravel/framework', '12.0.0']) })
    assert.match(patched.result.reason, /`patches\.lock\.json` could not be read/)
    for (const r of [failed, noLock, patched]) {
        assert.equal(r.result.outcome, 'issue-only')
        assert.ok(!r.api.log.some((e) => e.path.endsWith('/pulls')))
    }
})

test('an update that leaves the package below the release is an issue', async () => {
    const stuck = pkgs([PKG, '0.4.1'], ['uams-web/shared', '1.0.0'], ['laravel/framework', '12.0.0'])
    const { result } = await runApply({ lockAfter: { ...stuck, packages: [...stuck.packages].map((p) => (p.name === 'uams-web/shared' ? { ...p, version: '1.0.1' } : p)) } })
    assert.equal(result.outcome, 'issue-only')
    assert.match(result.reason, /resolves `uams-web\/aether-people` to 0\.4\.1, not 0\.4\.2/)
})

test('a branch or open pull request that appeared since the plan is left alone', async () => {
    const seo = repo('aether-seo', {}, { branch: true })
    const { result, api, t } = await runApply({ lockAfter: LOCK_BEFORE, repos: { 'UAMS-Web/aether-seo': seo } })
    assert.deepEqual(result, { outcome: 'skipped', reason: 'the branch `bump/uams-web/aether-people-0.4.2` exists with no open pull request' })
    assert.equal(api.warnings.length, 1)
    assert.deepEqual(api.log, [])
    assert.deepEqual(t.calls, [])
    const open = await runApply({ lockAfter: LOCK_BEFORE, repos: { 'UAMS-Web/aether-seo': repo('aether-seo', {}, { branch: true, pulls: [{ number: 3 }] }) } })
    assert.deepEqual(open.result, { outcome: 'skipped', reason: 'pull request #3 is already open' })
    assert.deepEqual(open.api.warnings, [])
})

test('an issue that already exists is reused, not filed twice', async () => {
    const after = pkgs([PKG, '0.4.2', { 'uams-web/shared': '^1.1' }], ['uams-web/shared', '1.1.0'], ['laravel/framework', '12.0.0'])
    const seo = repo('aether-seo', {}, { issues: [{ number: 41, title: issueTitle(PKG, 'v0.4.2') }] })
    const { result, api } = await runApply({ lockAfter: after, repos: { 'UAMS-Web/aether-seo': seo } })
    assert.deepEqual(result, { outcome: 'pull-request', issue: 41, pullRequest: 8 })
    assert.ok(!api.log.some((e) => e.path.endsWith('/issues')))
    assert.match(api.log.find((e) => e.path.endsWith('/pulls')).body.body, /^Closes #41\.$/m)
})

test('a board failure is a warning, never a lost pull request', async () => {
    const after = pkgs([PKG, '0.4.2', { 'uams-web/shared': '^1.1' }], ['uams-web/shared', '1.1.0'], ['laravel/framework', '12.0.0'])
    const dir = consumerDir({ lock: LOCK_BEFORE, composer: COMPOSER })
    const api = stand({ repos: { 'UAMS-Web/aether-seo': repo('aether-seo', {}) } })
    const fetch = (url, init) => (url.endsWith('/graphql') ? Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify({ errors: [{ message: 'no scope' }] }) }) : api.fetch(url, init))
    const t = tools(dir, { lockAfter: after })
    const result = await apply({ ...options(), consumer: ENTRY, dir, assignee: '', gitName: 'b', gitEmail: 'b@e.test' }, { ...api, fetch, exec: t.exec })
    assert.equal(result.outcome, 'pull-request')
    assert.equal(api.warnings.length, 1)
    assert.match(api.warnings[0], /not placed on project 1/)
})

// ---------------------------------------------------------------- labels (#297)

const AFTER = pkgs([PKG, '0.4.2', { 'uams-web/shared': '^1.1' }], ['uams-web/shared', '1.1.0'], ['laravel/framework', '12.0.0'])

test('the issue carries `afk` and `dependencies`, and the pull request `dependencies` (#297)', async () => {
    const { api } = await runApply({ lockAfter: AFTER })
    assert.deepEqual(api.log.find((e) => e.path.endsWith('/issues')).body.labels, ['afk', 'dependencies'])
    assert.deepEqual(api.log.find((e) => e.path.endsWith('/issues/8/labels'))?.body, { labels: ['dependencies'] })
})

/** `api.fetch`, answering 422 to a write whose labels include `dependencies`. */
const refusesLabel = (api) => (url, init) =>
    init?.method === 'POST' && JSON.parse(init.body ?? '{}').labels?.includes('dependencies')
        ? (api.log.push({ method: 'POST', path: url, refused: true }), Promise.resolve({ ok: false, status: 422, text: async () => '{"message":"Validation Failed"}' }))
        : api.fetch(url, init)

test('a repository that refuses the label still gets its issue and its pull request, with a warning for each (#297)', async () => {
    const dir = consumerDir({ lock: LOCK_BEFORE, composer: COMPOSER })
    const api = stand({ repos: { 'UAMS-Web/aether-seo': repo('aether-seo', {}) } })
    const t = tools(dir, { lockAfter: AFTER })
    const result = await apply({ ...options(), consumer: ENTRY, dir, assignee: '', gitName: 'b', gitEmail: 'b@e.test' }, { ...api, fetch: refusesLabel(api), exec: t.exec })
    assert.deepEqual(result, { outcome: 'pull-request', issue: 7, pullRequest: 8 })
    assert.deepEqual(api.log.filter((e) => e.path.endsWith('/issues') && !e.refused).map((e) => e.body.labels), [['afk']])
    assert.equal(api.warnings.length, 2)
})

// ---------------------------------------------------------------- consumers with patches (#298)

const listed = (target, url) => JSON.stringify({ _hash: 'h', patches: { [target]: [{ package: target, url, sha256: 's' }] } })
const OWN_PATCH = listed('laravel/framework', 'patches/framework.patch')

test('a consumer whose patches the update does not touch gets an issue and a pull request that closes it (#298)', async () => {
    const { result, api } = await runApply({ patches: OWN_PATCH, lockAfter: AFTER })
    assert.deepEqual(result, { outcome: 'pull-request', issue: 7, pullRequest: 8 })
    assert.match(api.log.find((e) => e.path.endsWith('/pulls')).body.body, /^Closes #7\.$/m)
})

test('an update that moves a patched package, or one that supplies patches, gets the issue only and says why (#298)', async () => {
    for (const [patches, name] of [
        [listed('uams-web/shared', 'patches/shared.patch'), 'uams-web/shared'],
        [listed('vendor/other', 'vendor/uams-web/shared/patches/other.patch'), 'uams-web/shared'],
        [listed('vendor/other', './lib/uams-web/aether-people/patches/other.patch'), PKG],
    ]) {
        const { result, api, t, dir } = await runApply({ patches, lockAfter: AFTER })
        assert.equal(result.outcome, 'issue-only', name)
        assert.match(result.reason, new RegExp(`the update moves .*\`${name}\`.*patches\\.lock\\.json`))
        assert.match(api.log.find((e) => e.path.endsWith('/issues')).body.body, /A pull request was not opened: the update moves/)
        assert.ok(!api.log.some((e) => e.path.endsWith('/pulls')))
        assert.ok(!t.calls.some((c) => c.startsWith('git ')))
        assert.equal(readFileSync(join(dir, 'composer.json'), 'utf8'), COMPOSER)
    }
})

test('patchesReason: declared patches, a patches package and an unreadable file count, and a near name does not (#298)', () => {
    const moved = [{ name: 'a/b' }]
    const lock = (extra) => ({ packages: [{ name: 'a/b', version: '1', extra }] })
    assert.equal(patchesReason('{"patches":[]}', lock(), lock(), moved), null)
    assert.equal(patchesReason(listed('x/y', 'vendor/a/bee/p.patch'), lock(), lock(), moved), null)
    assert.match(patchesReason('{"patches":[]}', lock(), lock({ patches: { 'x/y': {} } }), moved), /`a\/b`/)
    assert.match(patchesReason('{"patches":[]}', lock(), lock(), [{ name: 'uams-web/patches-x' }]), /patches-x/)
    for (const text of ['not json', '{}', '{"patches":["p"]}', '{"patches":{"x/y":[{}]}}']) assert.match(patchesReason(text, lock(), lock(), moved), /could not be read/, text)
})

test('a `patches-*` release files the issue only, in every consumer, and says why (#298)', async () => {
    const pkg = 'uams-web/patches-pest-plugin-mutate'
    const api = stand({ repos: { 'UAMS-Web/aether-seo': repo('aether-seo', { 'require-dev': { [pkg]: '^0.4.1' } }) } })
    const packagist = (url, init) => (url.startsWith('https://repo.packagist.org') ? Promise.resolve({ ok: true, status: 200, json: async () => ({ packages: { [pkg]: [{ version: 'v0.4.2' }] } }) }) : api.fetch(url, init))
    const { matrix, rows } = await plan(options({ pkg }), { ...api, fetch: packagist })
    assert.deepEqual(matrix.include, [])
    assert.equal(rows[0].action, 'filed an issue only (#7)')
    assert.match(api.log.find((e) => e.path.endsWith('/issues')).body.body, /A pull request was not opened: it is a patches package/)
})

// ---------------------------------------------------------------- earlier releases (#298)

const BOT = 'uams-web-release-bump[bot]'
const MAIL = 'bot@example.test'
const NAME = 'UAMS-Web/aether-seo'
const oldIssue = (number, version, login = BOT) => ({ number, title: issueTitle(PKG, version), user: { login } })
const oldPull = (number, version, login = BOT) => ({ number, user: { login }, head: { ref: branchName(PKG, version), repo: { full_name: NAME } } })
const commit = (author, committer = author) => ({ commit: { author: { email: author }, committer: { email: committer } } })

/** One consumer holding what earlier releases left, and `runApply` for `v0.4.2` over it. */
async function overEarlier(extra, over = {}) {
    const repos = { [NAME]: repo('aether-seo', {}, extra) }
    return runApply({ lockAfter: AFTER, repos, over: { botLogin: BOT, gitEmail: MAIL, ...over } })
}
const closed = (api) => api.log.filter((e) => e.method === 'PATCH').map((e) => e.path.split('/').slice(-2).join('/'))

test('a newer release closes the earlier issue and pull request, each with a comment naming the newer one (#298)', async () => {
    const dir = consumerDir({ lock: LOCK_BEFORE, composer: COMPOSER })
    const api = stand({ repos: { [NAME]: repo('aether-seo', {}, { issues: [oldIssue(3, 'v0.4.0')], pulls: [oldPull(4, 'v0.4.0')], commits: { 4: [commit(MAIL)] } }) } })
    const t = tools(dir, { lockAfter: AFTER })
    const result = await apply({ ...options({ botLogin: BOT }), consumer: ENTRY, dir, assignee: '', gitName: 'bot', gitEmail: MAIL }, { ...api, exec: t.exec })
    assert.equal(result.earlier, 'closed #4, #3')
    assert.deepEqual(closed(api), ['pulls/4', 'issues/3'])
    assert.deepEqual(api.log.filter((e) => e.path.endsWith('/comments')).map((e) => e.body.body.split('\n')[0]), Array(2).fill('Superseded by #7, which moves `uams-web/aether-people` to 0.4.2.'))
    assert.deepEqual(api.log.find((e) => e.path.endsWith('/issues/3') && e.method === 'PATCH').body, { state: 'closed', state_reason: 'not_planned' })
})

/** `apply` for `v0.4.2` with the workflow's own committer, over what `extra` holds. */
async function supersedeRun(extra) {
    const dir = consumerDir({ lock: LOCK_BEFORE, composer: COMPOSER })
    const api = stand({ repos: { [NAME]: repo('aether-seo', {}, extra) } })
    const t = tools(dir, { lockAfter: AFTER })
    const result = await apply({ ...options({ botLogin: BOT }), consumer: ENTRY, dir, assignee: '', gitName: 'bot', gitEmail: MAIL }, { ...api, exec: t.exec })
    return { result, api }
}

test('a pull request with someone else\'s commit is left open, with its issue, and named (#298)', async () => {
    for (const other of [commit('person@example.test'), commit(MAIL, 'noreply@github.com')]) {
        const { result, api } = await supersedeRun({ issues: [oldIssue(3, 'v0.4.0'), oldIssue(5, 'v0.3.0')], pulls: [oldPull(4, 'v0.4.0')], commits: { 4: [commit(MAIL), other] } })
        assert.deepEqual(closed(api), ['issues/5'])
        assert.equal(result.earlier, 'closed #5; left #4 open, which holds commits by someone else')
    }
})

test('only what the workflow opened for this package is closed (#298)', async () => {
    const { result, api } = await supersedeRun({
        issues: [oldIssue(3, 'v0.4.0', 'a-person'), { number: 9, title: issueTitle('uams-web/aether-peoples', 'v0.4.0'), user: { login: BOT } }],
        pulls: [oldPull(4, 'v0.4.0', 'a-person'), { ...oldPull(6, 'v0.4.0'), head: { ref: branchName(PKG, 'v0.4.0'), repo: { full_name: 'someone/fork' } } }],
    })
    assert.deepEqual(closed(api), [])
    assert.equal(result.earlier, undefined)
})

test('a release published after a newer one closes nothing, and neither does a run without the App\'s slug (#298)', async () => {
    const { api } = await supersedeRun({ issues: [oldIssue(3, 'v0.4.0'), oldIssue(11, 'v0.5.0')] })
    assert.deepEqual(closed(api), [])
    const unnamed = await overEarlier({ issues: [oldIssue(3, 'v0.4.0')] }, { botLogin: '' })
    assert.deepEqual(closed(unnamed.api), [])
})

test('the plan closes them when it files the issue only, and a dry run names them and writes nothing (#298)', async () => {
    const repos = () => ({
        'UAMS-Web/aether-nolock': repo('aether-nolock', { require: { [PKG]: '^0.4.1' } }, { files: ['composer.json'], issues: [oldIssue(3, 'v0.4.0')] }),
        [NAME]: repo('aether-seo', { require: { [PKG]: '^0.4.1' } }, { issues: [oldIssue(5, 'v0.4.0')], pulls: [oldPull(4, 'v0.4.1')], commits: { 4: [commit('person@example.test')] } }),
    })
    const dry = stand({ repos: repos() })
    const { rows } = await plan(options({ dryRun: true, botLogin: BOT, gitEmail: MAIL }), dry)
    const by = Object.fromEntries(rows.map((r) => [r.repository, r.action]))
    assert.match(by['UAMS-Web/aether-nolock'], /^would file an issue only: .*; would close #3$/)
    assert.equal(by[NAME], 'would file an issue and open a pull request; would close #5; would leave #4 open, which holds commits by someone else')
    assert.deepEqual(dry.log, [])

    const live = stand({ repos: repos() })
    const done = await plan(options({ botLogin: BOT, gitEmail: MAIL }), live)
    assert.equal(done.rows.find((r) => r.repository === 'UAMS-Web/aether-nolock').action, 'filed an issue only (#7); closed #3')
    assert.deepEqual(closed(live), ['issues/3'])
})

test('a close that GitHub refuses is a warning, and the pull request stands (#298)', async () => {
    const dir = consumerDir({ lock: LOCK_BEFORE, composer: COMPOSER })
    const api = stand({ repos: { [NAME]: repo('aether-seo', {}, { issues: [oldIssue(3, 'v0.4.0')] }) } })
    const fetch = (url, init) => (init?.method === 'PATCH' ? Promise.resolve({ ok: false, status: 403, text: async () => '{}' }) : api.fetch(url, init))
    const t = tools(dir, { lockAfter: AFTER })
    const result = await apply({ ...options({ botLogin: BOT }), consumer: ENTRY, dir, assignee: '', gitName: 'bot', gitEmail: MAIL }, { ...api, fetch, exec: t.exec })
    assert.equal(result.outcome, 'pull-request')
    assert.equal(api.warnings.length, 1)
})

test('both jobs pass the App slug, and the action hands it to the script (#298)', () => {
    assert.equal((workflow.match(/app-slug: \$\{\{ steps\.token\.outputs\.app-slug \}\}/g) ?? []).length, 2)
    assert.match(action, /APP_SLUG: \$\{\{ inputs\.app-slug \}\}/)
})

// ---------------------------------------------------------------- after review (#298)

/** `apply` for `v0.4.2` over what `extra` holds, with `composer` and `git` stood in for. */
async function applyOver(extra, { lock = LOCK_BEFORE, lockAfter = AFTER, fail, fetch } = {}) {
    const dir = consumerDir({ lock, composer: COMPOSER })
    const api = stand({ repos: { [NAME]: repo('aether-seo', {}, extra) } })
    const t = tools(dir, { lockAfter, fail })
    const result = await apply({ ...options({ botLogin: BOT }), consumer: ENTRY, dir, assignee: '', gitName: 'bot', gitEmail: MAIL }, { ...api, ...(fetch ? { fetch: fetch(api) } : {}), exec: t.exec })
    return { result, api, dir }
}
const commentsOn = (api, number) => api.log.filter((e) => e.path.endsWith(`/issues/${number}/comments`)).map((e) => e.body.body)

test('an earlier issue somebody has taken up stays open, with its pull request, and is told of the newer issue once (#298)', async () => {
    for (const [why, issue, extra] of [
        ['an assignee', { assignees: [{ login: 'person' }] }, {}],
        ['a comment by a person', { comments: 2 }, { comments: { 3: [{ user: { type: 'Bot' }, body: 'x' }, { user: { type: 'User' }, body: 'mine' }] } }],
        ['a linked branch', {}, { links: { 3: { branches: 1 } } }],
        ['a person\'s open pull request', {}, { links: { 3: { pulls: ['Bot', 'User'] } } }],
    ]) {
        const { result, api } = await applyOver({ issues: [{ ...oldIssue(3, 'v0.4.0'), ...issue }], pulls: [oldPull(4, 'v0.4.0')], commits: { 4: [commit(MAIL)] }, ...extra })
        assert.deepEqual(closed(api), [], why)
        assert.equal(result.earlier, 'left #3 open, which someone has taken up', why)
        assert.equal(commentsOn(api, 3).length, 1, why)
        assert.match(commentsOn(api, 3)[0], /see #7, which moves `uams-web\/aether-people` to 0\.4\.2/)
    }
    const bots = await applyOver({ issues: [{ ...oldIssue(3, 'v0.4.0'), comments: 1 }], comments: { 3: [{ user: { type: 'Bot' }, body: 'x' }] }, links: { 3: { pulls: ['Bot'] } } })
    assert.deepEqual(closed(bots.api), ['issues/3'])
})

test('links that cannot be read close nothing and mark the run (#298)', async () => {
    const fetch = (api) => (url, init) => (init?.body?.includes('linkedBranches') ? Promise.resolve({ ok: true, status: 200, text: async () => '{"errors":[{"message":"no"}]}' }) : api.fetch(url, init))
    const { result, api } = await applyOver({ issues: [oldIssue(3, 'v0.4.0')] }, { fetch })
    assert.deepEqual(closed(api), [])
    assert.equal(result.unclosed, true)
})

test('a refused or failed pull request closes nothing (#298)', async () => {
    const stuck = pkgs([PKG, '0.4.1'], ['uams-web/shared', '1.0.1'], ['laravel/framework', '12.0.0'])
    const other = pkgs([PKG, '0.4.2', { 'uams-web/shared': '^1.1' }], ['uams-web/shared', '1.1.0'], ['laravel/framework', '12.1.0'])
    const cms = (v, version) => pkgs([PKG, v, { 'statamic/cms': '^6.43.2' }], ['statamic/cms', version])
    for (const over of [{ fail: 'curl error 28: Operation timed out' }, { lockAfter: stuck }, { lockAfter: other }, { lock: cms('0.4.1', '6.43.2'), lockAfter: cms('0.4.2', '6.45.0') }]) {
        const { result, api } = await applyOver({ issues: [oldIssue(3, 'v0.4.0'), oldIssue(5, 'v0.3.0')], pulls: [oldPull(4, 'v0.4.0')], commits: { 4: [commit(MAIL)] } }, over)
        assert.equal(result.outcome, 'issue-only')
        assert.deepEqual(closed(api), [])
    }
})

test('a release that arrives after a newer one files and opens nothing, in the plan and in the move (#298)', async () => {
    const newer = { issues: [oldIssue(3, 'v0.4.3')], pulls: [oldPull(4, 'v0.4.3')] }
    const { result, api } = await applyOver(newer)
    assert.deepEqual(result, { outcome: 'skipped', reason: '#4 is already open for 0.4.3, a newer release' })
    assert.deepEqual(api.log, [])
    const planned = stand({ repos: { [NAME]: repo('aether-seo', { require: { [PKG]: '^0.4.1' } }, newer) } })
    const { matrix, rows } = await plan(options({ botLogin: BOT, gitEmail: MAIL }), planned)
    assert.deepEqual([matrix.include, planned.log], [[], []])
    assert.equal(rows[0].action, 'skipped: #4 is already open for 0.4.3, a newer release')
})

test('`statamic/cms` comes along only by a patch release (#298)', async () => {
    const lock = (v, cms) => pkgs([PKG, v, { 'statamic/cms': '^6.43.2' }], ['statamic/cms', cms])
    for (const [cms, outcome] of [['v6.43.5', 'pull-request'], ['v6.45.0', 'issue-only'], ['v7.0.0', 'issue-only']]) {
        const { result } = await applyOver({}, { lock: lock('0.4.1', 'v6.43.2'), lockAfter: lock('0.4.2', cms) })
        assert.equal(result.outcome, outcome, cms)
        if (outcome === 'issue-only') assert.match(result.reason, /`statamic\/cms` from v6\.43\.2 to v/)
    }
})

test('a close that failed is repeated without a second comment, does not stop the rest, and ends the run red (#298)', async () => {
    const dir = consumerDir({ lock: LOCK_BEFORE, composer: COMPOSER })
    const api = stand({ repos: { [NAME]: repo('aether-seo', {}, { issues: [oldIssue(3, 'v0.4.0'), oldIssue(5, 'v0.3.0')] }) } })
    let failed = false
    const fetch = (url, init) => {
        if (init?.method === 'PATCH' && !failed) return (failed = true, Promise.resolve({ ok: false, status: 502, text: async () => '{}' }))
        return api.fetch(url, init)
    }
    const results = []
    for (let run = 0; run < 2; run++) {
        writeFileSync(join(dir, 'composer.json'), COMPOSER)
        writeFileSync(join(dir, 'composer.lock'), JSON.stringify(LOCK_BEFORE))
        const t = tools(dir, { lockAfter: AFTER })
        results.push(await apply({ ...options({ botLogin: BOT }), consumer: ENTRY, dir, assignee: '', gitName: 'bot', gitEmail: MAIL }, { ...api, fetch, exec: t.exec }))
    }
    assert.equal(results[0].unclosed, true)
    assert.equal(results[0].earlier, 'closed #5')
    assert.equal(results[1].unclosed, undefined)
    assert.equal(commentsOn(api, 3).length, 1)
    assert.equal(commentsOn(api, 5).length, 1)

    const env = { GH_TOKEN: 't', PACKAGE: PKG, RELEASE_TAG: 'v0.4.2', APP_SLUG: 'uams-web-release-bump', GIT_EMAIL: MAIL, CONSUMER: JSON.stringify(ENTRY), CONSUMER_DIR: consumerDir({ lock: LOCK_BEFORE, composer: COMPOSER }) }
    const red = stand({ repos: { [NAME]: repo('aether-seo', {}, { issues: [oldIssue(3, 'v0.4.0')] }) } })
    const refuses = (url, init) => (init?.method === 'PATCH' ? Promise.resolve({ ok: false, status: 502, text: async () => '{}' }) : red.fetch(url, init))
    const t = tools(env.CONSUMER_DIR, { lockAfter: AFTER })
    await assert.rejects(main('apply', env, { ...red, fetch: refuses, exec: t.exec }), /could not be closed/)
})

test('a pull request with as many commits as GitHub lists is left alone (#298)', async () => {
    const commits = Array(250).fill(commit(MAIL))
    const api = await applyOver({ pulls: [oldPull(4, 'v0.4.0')], commits: { 4: commits } })
    assert.deepEqual(closed(api.api), [])
})

test('a person\'s issue with the title is not reused (#298)', async () => {
    const { result, api } = await applyOver({ issues: [{ number: 41, title: issueTitle(PKG, 'v0.4.2'), user: { login: 'a-person' } }] })
    assert.deepEqual(result, { outcome: 'pull-request', issue: 7, pullRequest: 8 })
    assert.match(api.log.find((e) => e.path.endsWith('/pulls')).body.body, /^Closes #7\.$/m)
})

test('one release of a package runs at a time and none is cancelled (#298)', () => {
    assert.match(workflow, /^concurrency:\n {2}group: release-bump-\$\{\{ inputs\.package \|\| github\.event\.repository\.name \}\}\n {2}cancel-in-progress: false\n {2}queue: max\n/m)
})

test('a person\'s comment or review on the pull request keeps it and its issue (#298)', async () => {
    for (const [why, extra] of [
        ['a comment', { comments: { 4: [{ user: { type: 'User' }, body: 'Hold: testing this.' }] } }],
        ['a review', { reviews: { 4: [{ user: { type: 'User' }, state: 'COMMENTED' }] } }],
        ['a review comment', { reviewComments: { 4: [{ user: { type: 'User' } }] } }],
    ]) {
        const { result, api } = await applyOver({ issues: [oldIssue(3, 'v0.4.0')], pulls: [oldPull(4, 'v0.4.0')], commits: { 4: [commit(MAIL)] }, ...extra })
        assert.deepEqual(closed(api), [], why)
        assert.equal(result.earlier, 'left #3 open, which someone has taken up', why)
        assert.equal(commentsOn(api, 3).length, 1, why)
    }
    const bots = await applyOver({ issues: [oldIssue(3, 'v0.4.0')], pulls: [oldPull(4, 'v0.4.0')], commits: { 4: [commit(MAIL)] }, reviews: { 4: [{ user: { type: 'Bot' } }] } })
    assert.deepEqual(closed(bots.api), ['pulls/4', 'issues/3'])
})

test('a pull request body a person edited last keeps it and its issue (#301)', async () => {
    const left = { issues: [oldIssue(3, 'v0.4.0')], pulls: [oldPull(4, 'v0.4.0')], commits: { 4: [commit(MAIL)] } }
    const edited = await applyOver({ ...left, pullEditors: { 4: 'User' } })
    assert.deepEqual(closed(edited.api), [])
    assert.equal(edited.result.earlier, 'left #3 open, which someone has taken up')
    assert.match(commentsOn(edited.api, 3)[0], /see #7, which moves/)
    const byBot = await applyOver({ ...left, pullEditors: { 4: 'Bot' } })
    assert.deepEqual(closed(byBot.api), ['pulls/4', 'issues/3'])
})

test('an issue body a person edited last counts as taken up (#298)', async () => {
    const edited = await applyOver({ issues: [oldIssue(3, 'v0.4.0')], links: { 3: { editor: 'User' } } })
    assert.deepEqual(closed(edited.api), [])
    const byBot = await applyOver({ issues: [oldIssue(3, 'v0.4.0')], links: { 3: { editor: 'Bot' } } })
    assert.deepEqual(closed(byBot.api), ['issues/3'])
})

test('a release with no pull request by design closes the earlier issue and no pull request (#298)', async () => {
    const patches = listed('uams-web/shared', 'patches/shared.patch')
    const extra = { issues: [oldIssue(3, 'v0.4.0'), oldIssue(5, 'v0.3.0')], pulls: [oldPull(4, 'v0.4.0')], commits: { 4: [commit(MAIL)] } }
    const repos = { [NAME]: repo('aether-seo', {}, extra) }
    const { result, api } = await runApply({ patches, lockAfter: AFTER, repos, over: { botLogin: BOT, gitEmail: MAIL } })
    assert.equal(result.outcome, 'issue-only')
    assert.deepEqual(closed(api), ['issues/5'])
})

test('a constraint the workflow does not rewrite closes nothing (#298)', async () => {
    const api = stand({ repos: { [NAME]: repo('aether-seo', { require: { [PKG]: '~0.4.1' } }, { issues: [oldIssue(3, 'v0.4.0')] }) } })
    const { rows } = await plan(options({ botLogin: BOT, gitEmail: MAIL }), api)
    assert.match(rows[0].action, /^filed an issue only \(#7\)$/)
    assert.deepEqual(closed(api), [])
})

// ---------------------------------------------------------------- the workflow

test('the workflow is callable, has no event trigger of its own, and names no secret', () => {
    assert.match(workflow, /^on:\n {2}workflow_call:/m)
    assert.doesNotMatch(workflow, /^ {2}(release|push|pull_request|schedule):/m)
    assert.match(workflow, /^permissions: \{\}$/m)
    assert.doesNotMatch(workflow, /secrets\.[A-Z]/)
    assert.match(workflow, /private-key: \$\{\{ secrets\[inputs\.app-private-key-secret\] \}\}/)
    assert.match(workflow, /client-id: \$\{\{ vars\[inputs\.client-id-variable\] \}\}/)
    assert.doesNotMatch(workflow, /app-id/)
})

test('both jobs mint a token with the App action and the second does not run for a dry run or an empty plan', () => {
    assert.equal((workflow.match(/uses: actions\/create-github-app-token@v3/g) ?? []).length, 2)
    const bump = workflow.slice(workflow.indexOf('\n  bump:'))
    assert.match(bump, /if: \$\{\{ !inputs\.dry-run && fromJSON\(needs\.plan\.outputs\.matrix\)\.include\[0\] != null \}\}/)
    assert.match(bump, /fail-fast: false/)
})

test('neither job reads RUN_REMOTE_CI, so a private package repository gets bump work (#254)', () => {
    assert.doesNotMatch(workflow.replace(/^#.*$/gm, ''), /RUN_REMOTE_CI/)
    const plan = workflow.slice(workflow.indexOf('\n  plan:'), workflow.indexOf('\n  bump:'))
    assert.doesNotMatch(plan, /^\s+if:/m)
})

test('the action declares every output the workflow reads from it, and each points at its step (#258)', () => {
    const declared = [...action.slice(action.indexOf('\noutputs:'), action.indexOf('\nruns:')).matchAll(/^ {2}([\w-]+):\n/gm)].map((m) => m[1])
    assert.ok(declared.includes('matrix'), 'action.yml declares no matrix output')
    // The workflow's steps that call the action, by id; each `steps.<id>.outputs.<name>` it reads must be declared.
    const ids = [...workflow.matchAll(/id: (\w+)\n\s+uses: [^\n]*\.github\/actions\/release-bump\n/g)].map((m) => m[1])
    assert.ok(ids.length >= 1, 'no workflow step calls the action')
    for (const id of ids) {
        for (const [, name] of workflow.matchAll(new RegExp(`steps\\.${id}\\.outputs\\.([\\w-]+)`, 'g'))) {
            assert.ok(declared.includes(name), `steps.${id}.outputs.${name} is read but action.yml declares no ${name} output`)
        }
    }
    // The declared value reads the id of the step that runs the script.
    const stepId = action.match(/\n {6}id: (\w+)\n {6}shell: bash/)?.[1]
    assert.ok(stepId, 'the script step has no id')
    for (const name of declared) assert.match(action, new RegExp(`value: \\$\\{\\{ steps\\.${stepId}\\.outputs\\.${name} \\}\\}`))
})

test('every input the ticket names exists, and nothing in the workflow merges', () => {
    for (const name of ['package', 'release-tag', 'client-id-variable', 'app-private-key-secret', 'issue-only-repositories', 'dry-run', 'project-number', 'packagist-wait-minutes', 'pull-request-assignee']) {
        assert.match(workflow, new RegExp(`^ {6}${name}:$`, 'm'), name)
    }
    assert.doesNotMatch(workflow + readFileSync(join(root, '.github', 'actions', 'release-bump', 'release-bump.mjs'), 'utf8'), /gh pr merge|\/merge['"`]|auto_merge|enableAutoMerge|enablePullRequestAutoMerge/)
})

test('a pre-release is skipped by the plan, whatever the caller does with the event', () => {
    assert.match(workflow, /prerelease: \$\{\{ github\.event\.release\.prerelease \|\| 'false' \}\}/)
})
