// Run with `node --test scripts/*.test.mjs`. Covers `.github/actions/host-tests/host-tests.mjs` against a stand-in for
// the GitHub API, and the text of `.github/workflows/host-tests.yml` (UAMS-Web/uams-ci-workflows#197). No network call.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, createVerify } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appJwt, cancel, dependenciesChanged, documentationOnly, run } from '../.github/actions/host-tests/host-tests.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const SHA = 'a'.repeat(40)
const TITLE = `Host tests of uams-web/aether-people at ${SHA}`

const pullRequest = (over = {}) => ({
    number: 7,
    draft: false,
    changed_files: 1,
    head: { sha: SHA, repo: { full_name: 'UAMS-Web/aether-people' } },
    base: { sha: 'b'.repeat(40) },
    ...over,
})

/** Runs `mode` over a stand-in API. `statuses` are the run's successive states after it first appears. */
async function drive(mode, o = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'host-tests-'))
    const calls = []
    const statuses = [...(o.statuses ?? [['completed', 'success']])]
    let dispatched = false
    let clock = 0
    const theRun = ([status, conclusion]) => ({ id: 2, display_title: TITLE, status, conclusion, html_url: 'https://example.test/runs/2' })
    const older = { id: 1, display_title: TITLE, status: 'completed', conclusion: 'success', html_url: 'https://example.test/runs/1' }
    const json = (value, status = 200) => ({ ok: status < 300, status, text: async () => (value === null ? '' : JSON.stringify(value)) })
    const composer = (value) => ({ content: Buffer.from(JSON.stringify(value)).toString('base64') })
    const fetch = async (url, { method, body }) => {
        const path = url.replace('https://api.github.com', '')
        calls.push({ method, path, body: body && JSON.parse(body) })
        const fault = o.faults?.find((f) => f.times > 0 && path.includes(f.path))
        if (fault) {
            fault.times--
            if (fault.kind === 'reset') throw new Error('socket hang up')
            if (fault.kind === 'body') return { ok: true, status: 200, text: async () => Promise.reject(new Error('terminated')) }
            return json({ message: 'Bad gateway' }, 502)
        }
        if (path.includes('/pulls/7/files')) return json(o.files ?? [{ filename: 'src/A.php' }])
        if (path.includes('/contents/composer.json')) {
            const head = path.endsWith(SHA)
            return json(composer(head ? (o.head ?? { name: 'uams-web/aether-people' }) : (o.base ?? { name: 'uams-web/aether-people' })))
        }
        if (path.includes('/compare/')) return json({ merge_base_commit: { sha: 'c'.repeat(40) } })
        if (path.endsWith('/installation')) return json({ id: 5 })
        if (path.endsWith('/access_tokens')) return json({ token: `t${calls.length}` })
        if (path.endsWith('/dispatches')) {
            dispatched = true
            return json(null, 204)
        }
        if (path.includes('/workflows/package-host-tests.yml/runs')) {
            return json({ workflow_runs: dispatched || o.alreadyDispatched ? [theRun(['queued', null]), older] : [older] })
        }
        if (path.endsWith('/cancel')) return json(null, o.cancelStatus ?? 202)
        if (path.endsWith('/actions/runs/2')) return json(theRun(statuses.length > 1 ? statuses.shift() : statuses[0]))
        return json({ message: `unexpected ${path}` }, 404)
    }
    const eventFile = join(dir, 'event.json')
    const stateFile = join(dir, 'state.json')
    const summaryFile = join(dir, 'summary.md')
    writeFileSync(eventFile, JSON.stringify({ pull_request: o.pr ?? pullRequest() }))
    writeFileSync(summaryFile, '')
    if (o.state) writeFileSync(stateFile, JSON.stringify(o.state))
    const env = {
        GITHUB_EVENT_PATH: eventFile,
        GITHUB_EVENT_NAME: o.eventName ?? 'pull_request',
        GITHUB_REPOSITORY: 'UAMS-Web/aether-people',
        GITHUB_STEP_SUMMARY: summaryFile,
        STATE_FILE: stateFile,
        GH_TOKEN: 'caller',
        APP_ID: o.appId ?? '123',
        APP_PRIVATE_KEY: o.key ?? privateKey,
    }
    const log = console.log
    console.log = () => {}
    try {
        const code = await mode(env, { fetch, now: () => clock, sleep: async (ms) => void (clock += ms) })
        return { code, calls, summary: readFileSync(summaryFile, 'utf8'), state: existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : null }
    } finally {
        console.log = log
        rmSync(dir, { recursive: true, force: true })
    }
}

const dispatches = (r) => r.calls.filter((c) => c.path.endsWith('/dispatches'))
const cancels = (r) => r.calls.filter((c) => c.path.endsWith('/cancel'))

test('a ready pull request starts a run for its head commit on main, waits for it and links it', async () => {
    const r = await drive(run, { statuses: [['in_progress', null], ['completed', 'success']] })
    assert.equal(r.code, 0)
    assert.deepEqual(dispatches(r).map((c) => c.body), [{ ref: 'main', inputs: { package: 'uams-web/aether-people', ref: SHA } }])
    assert.equal(r.state.runId, 2, 'the run that was there before the dispatch is not the one waited for')
    assert.match(r.summary, /\]\(https:\/\/example\.test\/runs\/2\)/)
    assert.match(r.summary, /concluded `success`/)
})

for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
    test(`a run that concludes ${conclusion} fails the job`, async () => {
        const r = await drive(run, { statuses: [['completed', conclusion]] })
        assert.equal(r.code, 1)
    })
}

for (const [name, options, reason] of [
    ['a fork pull request', { pr: pullRequest({ head: { sha: SHA, repo: { full_name: 'someone/aether-people' } } }) }, /fork/],
    ['a pull request whose fork is gone', { pr: pullRequest({ head: { sha: SHA, repo: null } }) }, /fork/],
    ['a draft', { pr: pullRequest({ draft: true }) }, /draft/],
    ['a push', { eventName: 'push' }, /not `pull_request`/],
    [
        'a documentation-or-tooling-only change',
        {
            pr: pullRequest({ changed_files: 6 }),
            files: ['docs/a.png', '.claude/x.mjs', '.agents/y', '.cursor/z', '.vscode/s.json', 'src/README.MD'].map((filename) => ({ filename })),
        },
        /documentation or tooling/,
    ],
]) {
    test(`${name} starts no run, and needs no credential`, async () => {
        const r = await drive(run, { ...options, appId: '', key: '' })
        assert.equal(r.code, 0)
        assert.equal(dispatches(r).length, 0)
        assert.match(r.summary, reason)
    })
}

test('one file outside the documentation paths, a rename out of them, or a short file list runs the tests', () => {
    const doc = { filename: 'docs/a.md' }
    assert.equal(documentationOnly([doc], 1), true)
    assert.equal(documentationOnly([doc, { filename: 'src/A.php' }], 2), false)
    assert.equal(documentationOnly([{ filename: 'docs/A.php', previous_filename: 'src/A.php' }], 1), false)
    assert.equal(documentationOnly([{ filename: 'tests/docs/A.php' }], 1), false)
    assert.equal(documentationOnly([doc], 3001), false)
    assert.equal(documentationOnly([], 0), false)
})

for (const [name, options, message] of [
    ['the app-id', { appId: '' }, /`app-id` input/],
    ['the private key', { key: '' }, /`app-private-key` secret/],
]) {
    test(`a missing ${name} fails with a message that names it, before anything is started`, async () => {
        await assert.rejects(drive(run, options), message)
    })
}

test('a private key that is not a key fails with a message that says so', async () => {
    await assert.rejects(drive(run, { key: 'not a key' }), /private key could not sign/)
})

test('a composer.json with no uams-web package name fails', async () => {
    await assert.rejects(drive(run, { head: { name: 'other/thing' } }), /no `uams-web\/\*` package/)
})

test('a changed dependency is named in the summary, and another composer.json edit is not', async () => {
    const files = [{ filename: 'composer.json' }]
    const name = 'uams-web/aether-people'
    const changed = await drive(run, { files, head: { name, require: { php: '^8.4' } }, base: { name, require: { php: '^8.3' } } })
    assert.match(changed.summary, /installed dependency versions/)
    const same = await drive(run, { files, head: { name, description: 'new' }, base: { name } })
    assert.doesNotMatch(same.summary, /installed dependency versions/)
    assert.equal(dependenciesChanged({ 'require-dev': { a: '1', b: '2' } }, { 'require-dev': { b: '2', a: '1' } }), false)
})

test('a wait past an hour mints a second token, so the token that expired is not used', async () => {
    const r = await drive(run, { statuses: [...Array(70).fill(['in_progress', null]), ['completed', 'success']] })
    assert.equal(r.code, 0)
    const minted = r.calls.filter((c) => c.path.endsWith('/access_tokens'))
    assert.equal(minted.length, 2)
    assert.deepEqual(minted[0].body, { repositories: ['uams-statamic'], permissions: { actions: 'write' } })
})

for (const [name, fault] of [
    ['a 502 on the token request', { path: '/access_tokens', kind: 502, times: 2 }],
    ['a reset on the token request', { path: '/access_tokens', kind: 'reset', times: 1 }],
    ['a body cut off while polling', { path: '/actions/runs/2', kind: 'body', times: 1 }],
]) {
    test(`${name} is retried, so the run is not cancelled for it`, async () => {
        const r = await drive(run, { faults: [fault] })
        assert.equal(r.code, 0)
        assert.equal(fault.times, 0)
    })
}

test('a failed dispatch is not repeated', async () => {
    const faults = [{ path: '/dispatches', kind: 502, times: 5 }]
    await assert.rejects(drive(run, { faults }), /dispatches answered 502/)
    assert.equal(faults[0].times, 4)
})

test('the App token is a JWT signed with the key', () => {
    const [head, body, signature] = appJwt('123', privateKey, 1_000_000_000).split('.')
    assert.equal(createVerify('RSA-SHA256').update(`${head}.${body}`).verify(publicKey, signature, 'base64url'), true)
    assert.deepEqual(JSON.parse(Buffer.from(body, 'base64url')), { iat: 999_940, exp: 1_000_540, iss: '123' })
})

test('cancel cancels the run the job started while it is still going', async () => {
    const r = await drive(cancel, { state: { title: TITLE, before: [1], runId: 2 }, statuses: [['in_progress', null]] })
    assert.equal(cancels(r).length, 1)
    assert.match(cancels(r)[0].path, /uams-statamic\/actions\/runs\/2\/cancel$/)
})

test('cancel finds a run dispatched just before the job was cancelled, and leaves older runs alone', async () => {
    const r = await drive(cancel, { state: { title: TITLE, before: [1] }, alreadyDispatched: true, statuses: [['queued', null]] })
    assert.deepEqual(cancels(r).map((c) => c.path), ['/repos/UAMS-Web/uams-statamic/actions/runs/2/cancel'])
})

test('cancel does nothing when no run was started or the run has finished', async () => {
    assert.equal((await drive(cancel, {})).calls.length, 0)
    const done = await drive(cancel, { state: { title: TITLE, before: [1], runId: 2 } })
    assert.equal(cancels(done).length, 0)
})

test('the workflow cancels an earlier run on a newer push and then cancels the run it started', () => {
    const workflow = readFileSync(join(root, '.github', 'workflows', 'host-tests.yml'), 'utf8').replace(/\r\n/g, '\n')
    assert.match(workflow, /^ {4}concurrency:\n {6}group: host-app-tests-\$\{\{ github\.repository \}\}-\$\{\{ github\.event\.pull_request\.number \|\| github\.ref \}\}\n {6}cancel-in-progress: true$/m)
    assert.match(workflow, /if: cancelled\(\) \|\| failure\(\)\n {8}uses: \$\/\.github\/actions\/host-tests\n {8}with:\n {10}mode: cancel$/m)
})
