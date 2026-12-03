// The text of the chain as its tests read it (UAMS-Web/uams-ci-workflows#100): `ci.yml`, with the jobs of
// `mutate.yml` appended under its own `jobs:` key. The mutation jobs moved to `mutate.yml`, and a test that looks a job
// or step up by id finds it in either file through this one text. The inputs, the secrets and the header stay those of
// `ci.yml`, because only the jobs of `mutate.yml` are appended.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const workflows = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows')
const read = (name) => readFileSync(join(workflows, name), 'utf8').replace(/\r\n/g, '\n')

/** The jobs of `mutate.yml`, from the line after its `jobs:` key, each indented as in the file. */
export function mutateJobsText() {
    const text = read('mutate.yml')
    const at = text.indexOf('\njobs:\n')
    if (at === -1) throw new Error('mutate.yml has no `jobs:` key')
    return text.slice(at + '\njobs:\n'.length)
}

/** `ci.yml` with the jobs of `mutate.yml` appended, line endings normalized to LF. */
export function chainText() {
    return read('ci.yml').replace(/\n*$/, '\n') + '\n' + mutateJobsText()
}
