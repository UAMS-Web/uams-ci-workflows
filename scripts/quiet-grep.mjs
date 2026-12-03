// Find a pipe into a quiet `grep` in workflow text (UAMS-Web/uams-ci-workflows#112).
//
// Every `run:` step in this repository's workflows and actions runs under bash with `-e -o pipefail`. A quiet
// `grep` (`-q`, `--quiet`, `--silent`) exits on its first match and closes the pipe, so the command writing into
// that pipe can fail with `SIGPIPE` or `write error: Broken pipe`, and `pipefail` turns the match into a failure.
// That is how the PCOV check reported PCOV missing when it was loaded (#110). Read the text without a pipe instead:
// `grep -q PATTERN file`, or `grep -q PATTERN <<< "$text"`.

/** Whether one `grep` option token makes it quiet: a short-option cluster holding `q`, or `--quiet` / `--silent`. */
export function isQuietOption(token) {
    if (token === '--quiet' || token === '--silent') return true
    return /^-[A-Za-z0-9]*q[A-Za-z0-9]*$/.test(token)
}

/** Short options of `grep` that take the next token as their argument, so that token is not the pattern. */
const TAKES_ARGUMENT = new Set(['-e', '-f', '-m', '-A', '-B', '-C', '-d', '-D'])

/** Whether the `grep` call whose arguments start at `rest` is quiet. Stops at the first token that is not an option. */
export function quietGrepCall(rest) {
    const tokens = rest.trim().split(/\s+/)
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]
        if (token === '--' || !token.startsWith('-')) return false
        if (isQuietOption(token)) return true
        if (TAKES_ARGUMENT.has(token)) i++
    }
    return false
}

/**
 * Every pipe into a quiet `grep` in the text, as `{ line, text }` with the 1-based number of the line it starts on.
 * A line ending in `\` is joined to the next, as the shell joins it. `||` is not a pipe; `|&` is.
 */
export function quietGrepPipes(text) {
    const lines = text.replace(/\r\n/g, '\n').split('\n')
    const found = []
    for (let i = 0; i < lines.length; i++) {
        const start = i
        let joined = lines[i]
        while (/\\\s*$/.test(joined) && i + 1 < lines.length) {
            joined = joined.replace(/\\\s*$/, ' ') + lines[++i]
        }
        for (const match of joined.matchAll(/(?<!\|)\|&?(?!\|)\s*grep\b/g)) {
            if (quietGrepCall(joined.slice(match.index + match[0].length))) {
                found.push({ line: start + 1, text: joined.trim() })
                break
            }
        }
    }
    return found
}
