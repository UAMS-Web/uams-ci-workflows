// The steps of `.github/workflows/host-tests.yml` (UAMS-Web/uams-ci-workflows#197). `run` decides whether a pull request
// needs the site's host-app tests, starts `package-host-tests.yml` on UAMS-Web/uams-statamic, and waits for that run.
// `cancel` cancels the run `run` started when the job is cancelled or fails while the run is still going.
//
// The App token is minted here, not by a token action, because an installation token lasts one hour and a host-test
// run can take about three. No dependencies: Node's own `fetch` and `crypto`.

import { createSign } from 'node:crypto'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const SITE = 'UAMS-Web/uams-statamic'
export const WORKFLOW = 'package-host-tests.yml'
const DOC_DIRECTORIES = ['docs/', '.claude/', '.agents/', '.cursor/', '.vscode/']
const FIND_INTERVAL = 10_000
const FIND_ATTEMPTS = 60
const WAIT_INTERVAL = 60_000
const TOKEN_LIFE = 50 * 60_000

export const isDocumentation = (path) => path.toLowerCase().endsWith('.md') || DOC_DIRECTORIES.some((d) => path.startsWith(d))

/** A rename counts by both its names, so moving a source file into `docs/` is not a documentation change. */
export function documentationOnly(files, changedFiles) {
    // A list shorter than the pull request says (the API stops at 3000 files) cannot show that every file is documentation.
    if (files.length === 0 || files.length < changedFiles) return false
    return files.every((f) => isDocumentation(f.filename) && (!f.previous_filename || isDocumentation(f.previous_filename)))
}

/** Why this event starts no run, or null when the pull request's files decide. */
export function skipReason(eventName, event, repository) {
    const pr = event.pull_request
    if (eventName !== 'pull_request' || !pr) return `the event is \`${eventName}\`, not \`pull_request\``
    if (pr.head.repo?.full_name !== repository) return 'the pull request comes from a fork'
    if (pr.draft) return 'the pull request is a draft'
    return null
}

export const runName = (pkg, sha) => `Host tests of ${pkg} at ${sha}`

export function dependenciesChanged(before, after) {
    const read = (c) =>
        JSON.stringify(['require', 'require-dev'].map((k) => Object.entries(c?.[k] ?? {}).sort(([a], [b]) => a.localeCompare(b))))
    return read(before) !== read(after)
}

export function appJwt(appId, privateKey, now) {
    const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const seconds = Math.floor(now / 1000)
    const body = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: seconds - 60, exp: seconds + 540, iss: appId })}`
    return `${body}.${createSign('RSA-SHA256').update(body).sign(privateKey, 'base64url')}`
}

class HttpError extends Error {
    constructor(method, path, status, message) {
        super(`${method} ${path} answered ${status}: ${message}`)
        this.status = status
    }
}

function client(env, { fetch, sleep, now }) {
    const api = env.GITHUB_API_URL || 'https://api.github.com'
    const request = async (token, method, path, body) => {
        // Only a read is repeated: a repeated dispatch would start a second run.
        const attempts = method === 'GET' ? 5 : 1
        for (let attempt = 1; ; attempt++) {
            let response
            try {
                response = await fetch(`${api}${path}`, {
                    method,
                    headers: {
                        accept: 'application/vnd.github+json',
                        authorization: `Bearer ${token}`,
                        'x-github-api-version': '2022-11-28',
                        'user-agent': 'uams-ci-workflows-host-tests',
                    },
                    body: body === undefined ? undefined : JSON.stringify(body),
                })
            } catch (error) {
                if (attempt < attempts) {
                    await sleep(FIND_INTERVAL * attempt)
                    continue
                }
                throw new Error(`${method} ${path} failed: ${error.message}`)
            }
            if (response.ok) {
                const text = await response.text()
                return text === '' ? null : JSON.parse(text)
            }
            if (attempt < attempts && (response.status >= 500 || response.status === 429)) {
                await sleep(FIND_INTERVAL * attempt)
                continue
            }
            throw new HttpError(method, path, response.status, (await response.text()).slice(0, 300))
        }
    }

    let installation
    let token
    let mintedAt = 0
    const appToken = async () => {
        if (token && now() - mintedAt < TOKEN_LIFE) return token
        let jwt
        try {
            jwt = appJwt(env.APP_ID, env.APP_PRIVATE_KEY, now())
        } catch (error) {
            throw new Error(`The private key could not sign a token: ${error.message}`)
        }
        installation ??= (await request(jwt, 'GET', `/repos/${SITE}/installation`)).id
        const minted = await request(jwt, 'POST', `/app/installations/${installation}/access_tokens`, {
            repositories: [SITE.split('/')[1]],
            permissions: { actions: 'write' },
        })
        token = minted.token
        mintedAt = now()
        console.log(`::add-mask::${token}`)
        return token
    }

    return {
        caller: (path) => request(env.GH_TOKEN, 'GET', path),
        site: async (method, path, body) => request(await appToken(), method, `/repos/${SITE}${path}`, body),
    }
}

/** The ids of the dispatched runs of this package at this commit. */
async function runsNamed(github, title) {
    const list = await github.site('GET', `/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=100`)
    return list.workflow_runs.filter((r) => r.display_title === title)
}

async function findRun(github, state, sleep, attempts) {
    for (let attempt = 0; attempt < attempts; attempt++) {
        const found = (await runsNamed(github, state.title)).find((r) => !state.before.includes(r.id))
        if (found) return found
        await sleep(FIND_INTERVAL)
    }
    return null
}

const requireCredential = (env) => {
    const missing = [
        ['APP_ID', 'the `app-id` input'],
        ['APP_PRIVATE_KEY', 'the `app-private-key` secret'],
    ]
        .filter(([name]) => !env[name]?.trim())
        .map(([, label]) => label)
    if (missing.length > 0) {
        throw new Error(
            `The caller passed no value for ${missing.join(' or ')}. Pass the GitHub App's ID and private key. ` +
                'A Dependabot pull request reads the Dependabot secrets, not the Actions secrets.',
        )
    }
}

const summary = (env, line) => {
    console.log(line)
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n\n`)
}

export async function run(env, deps) {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
    const repository = env.GITHUB_REPOSITORY
    const skip = (reason) => {
        summary(env, `No host-test run was started: ${reason}.`)
        return 0
    }

    const early = skipReason(env.GITHUB_EVENT_NAME, event, repository)
    if (early) return skip(early)

    const github = client(env, deps)
    const pr = event.pull_request
    const files = []
    for (let page = 1; page <= 30; page++) {
        const batch = await github.caller(`/repos/${repository}/pulls/${pr.number}/files?per_page=100&page=${page}`)
        files.push(...batch)
        if (batch.length < 100) break
    }
    if (documentationOnly(files, pr.changed_files)) return skip('every changed file is documentation or tooling')

    requireCredential(env)

    const sha = pr.head.sha
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('The pull request head is not a full commit SHA.')
    const composerAt = async (ref) => {
        const file = await github.caller(`/repos/${repository}/contents/composer.json?ref=${ref}`)
        return JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'))
    }
    const composer = await composerAt(sha)
    const pkg = composer.name
    if (typeof pkg !== 'string' || !/^uams-web\/[a-z0-9._-]+$/.test(pkg)) {
        throw new Error('composer.json at the head commit names no `uams-web/*` package.')
    }

    if (files.some((f) => f.filename === 'composer.json')) {
        const compare = await github.caller(`/repos/${repository}/compare/${pr.base.sha}...${sha}?per_page=1`)
        if (dependenciesChanged(await composerAt(compare.merge_base_commit.sha), composer)) {
            summary(env, "**This pull request changes `composer.json` dependencies. The run used the site's installed dependency versions, not these.**")
        }
    }

    const title = runName(pkg, sha)
    const state = { title, before: (await runsNamed(github, title)).map((r) => r.id) }
    // Written before the dispatch, so a job cancelled between the two still has a run to look for.
    const save = () => writeFileSync(env.STATE_FILE, JSON.stringify(state))
    save()
    await github.site('POST', `/actions/workflows/${WORKFLOW}/dispatches`, { ref: 'main', inputs: { package: pkg, ref: sha } })

    const found = await findRun(github, state, deps.sleep, FIND_ATTEMPTS)
    if (!found) throw new Error(`${SITE} showed no run named \`${title}\` within 10 minutes of the dispatch.`)
    state.runId = found.id
    save()
    summary(env, `[${title}](${found.html_url})`)

    let current = found
    while (current.status !== 'completed') {
        await deps.sleep(WAIT_INTERVAL)
        current = await github.site('GET', `/actions/runs/${found.id}`)
    }
    summary(env, `The host-test run concluded \`${current.conclusion}\`.`)
    if (current.conclusion === 'success') return 0
    console.log(`::error::The host-test run concluded ${current.conclusion}: ${found.html_url}`)
    return 1
}

export async function cancel(env, deps) {
    let state
    try {
        state = JSON.parse(readFileSync(env.STATE_FILE, 'utf8'))
    } catch (error) {
        if (error.code !== 'ENOENT') throw error
        console.log('No host-test run was started, so there is none to cancel.')
        return 0
    }
    const github = client(env, deps)
    const id = state.runId ?? (await findRun(github, state, deps.sleep, 6))?.id
    if (!id) {
        console.log(`::warning::No run named ${state.title} appeared, so none was cancelled. Check ${SITE}.`)
        return 0
    }
    if ((await github.site('GET', `/actions/runs/${id}`)).status === 'completed') return 0
    try {
        await github.site('POST', `/actions/runs/${id}/cancel`)
    } catch (error) {
        // 409: the run finished between the read and the cancel.
        if (error.status !== 409) throw error
    }
    console.log(`Cancelled host-test run ${id} on ${SITE}.`)
    return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const mode = { run, cancel }[process.argv[2]]
    const deps = { fetch, now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }
    try {
        if (!mode) throw new Error('Usage: host-tests.mjs run|cancel')
        process.exitCode = await mode(process.env, deps)
    } catch (error) {
        console.log(`::error::${error.message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`)
        process.exitCode = 1
    }
}
