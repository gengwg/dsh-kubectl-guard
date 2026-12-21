// Parses a shell command string into kubectl invocations.
//
// Safety posture: this is a gate, so it must never under-report. Anything it
// cannot confidently read is reported as ambiguous, and the caller treats
// ambiguity as a mutation.

const OPERATORS = new Set(['&&', '||', '|', ';', '\n', '&'])
const isExpansionStart = (ch) => ch !== undefined && (ch === '{' || /[A-Za-z0-9_@*#?$!(-]/.test(ch))
const isAssignmentWord = (text) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(text)

// Redirections may precede the command word (`2>&1 kubectl ...`). Match an
// optional fd plus the operator and note whether the target is attached.
const REDIRECTION = /^(?:[0-9]+)?(&>>?|[<>]&|<>|>\||<<<?-?|>>?)(.*)$/
function redirection(text) {
  const match = REDIRECTION.exec(text)
  return match === null ? null : { targetAttached: match[2] !== '' }
}

/**
 * Read a simple `$(...)` command substitution starting at `$`. Returns the
 * closing index and inner command, or null when a quote never closes.
 * `simple` is false for nested syntax (`$(`, subshells, arithmetic, comments,
 * heredoc lines); those keep the whole command opaque as before.
 */
function scanSubstitution(text, start) {
  let quote = null
  let simple = true
  for (let i = start + 2; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\' && quote === '"') {
        if (text[i + 1] === '\n' || text[i + 1] === '\r') simple = false
        i++; continue
      }
      if (ch === quote) { quote = null; continue }
      if (ch === '$' && text[i + 1] === '(') simple = false
      continue
    }
    if (ch === '\\') {
      if (text[i + 1] === '\n' || text[i + 1] === '\r') simple = false
      i++; continue
    }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === ')') {
      const inner = text.slice(start + 2, i)
      if (/(^|[\s;|&(])case([\s;|&)]|$)/.test(inner)) simple = false
      return { end: i, inner, simple }
    }
    if (ch === '(' || ch === '\n' || ch === '\r' || ch === '`') simple = false
    if (ch === '$' && text[i + 1] === '(') simple = false
    if (ch === '#') simple = false
  }
  return null
}

/** Tokenize one command, honoring quotes so operators inside strings do not split it. */
function tokenize(text) {
  const tokens = []
  const substitutions = []
  const unquotedSubstitutions = []
  let opaque = false
  let current = ''
  let quote = null
  let dynamic = false
  let splittable = false
  let dynamicAt = -1
  let redirTail = false
  let atCommandStart = true
  // A word in assignment position (`X=...`) is not word-split. The same text
  // after a command name is an ordinary argument and still splits.
  const assignmentWord = () => atCommandStart && isAssignmentWord(current)
  const noteExpansion = (splits = quote === null) => {
    if (dynamicAt === -1) dynamicAt = current.length
    dynamic = true
    if (splits) splittable = true
  }
  const push = () => {
    if (current !== '') {
      const assignment = atCommandStart && isAssignmentWord(current)
      if (atCommandStart && !assignment) atCommandStart = false
      tokens.push({ text: current, dynamic, splittable, dynamicAt })
      current = ''
      dynamic = false
      splittable = false
      dynamicAt = -1
    }
    redirTail = false
  }
  const operator = (text) => {
    tokens.push({ text, dynamic: false, splittable: false, dynamicAt: -1 })
    redirTail = false
    atCommandStart = true
  }

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote === "'") {
      // Single quotes are literal: backticks and expansions are inert.
      redirTail = false
      if (ch === "'") { quote = null; continue }
      current += ch
      continue
    }
    if (ch === '\\') { current += text[++i] ?? ''; redirTail = false; continue }
    // An unescaped backtick is active outside single quotes, including in double quotes.
    if (ch === '`') { opaque = true; current += ch; redirTail = false; continue }
    if (quote === '"') {
      redirTail = false
      if (ch === '"') { quote = null; continue }
      if (ch === '$' && text[i + 1] === '(') {
        const sub = scanSubstitution(text, i)
        if (sub === null) { opaque = true; noteExpansion(); current += ch; continue }
        noteExpansion()
        current += '$()'
        if (sub.simple) substitutions.push(sub.inner)
        else opaque = true
        i = sub.end
        continue
      }
      if (ch === '$' && isExpansionStart(text[i + 1])) noteExpansion()
      current += ch
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; redirTail = false; continue }
    if (ch === '$' && text[i + 1] === '(') {
      const sub = scanSubstitution(text, i)
      if (sub === null) { opaque = true; noteExpansion(); current += ch; redirTail = false; continue }
      const assignment = assignmentWord()
      noteExpansion(!assignment)
      current += '$()'
      redirTail = false
      if (!sub.simple) opaque = true
      else if (assignment) substitutions.push(sub.inner)
      else unquotedSubstitutions.push(sub.inner)
      i = sub.end
      continue
    }
    if (ch === ' ' || ch === '\t') { push(); continue }
    const pending = text.slice(i, i + 2)
    if (OPERATORS.has(pending)) { push(); operator(pending); i++; continue }
    // `>&`, `<&`, `&>` and `>|` are redirections, not `&`/`|` operators.
    if (ch === '&' && text[i + 1] === '>') { push(); current += ch; redirTail = false; continue }
    if ((ch === '&' || ch === '|') && redirTail) {
      current += ch
      redirTail = false
      continue
    }
    if (OPERATORS.has(ch)) { push(); operator(ch); continue }
    if (ch === '$' && isExpansionStart(text[i + 1])) noteExpansion(!assignmentWord())
    current += ch
    redirTail = ch === '>' || ch === '<'
  }
  push()
  return { tokens, unterminated: quote !== null, opaque, substitutions, unquotedSubstitutions }
}

/** Split a token stream into command segments on shell operators. */
function segments(tokens) {
  const out = [[]]
  for (const t of tokens) {
    if (OPERATORS.has(t.text)) out.push([])
    else out[out.length - 1].push(t)
  }
  return out.filter((s) => s.length > 0)
}

// Flags that consume the following token. Needed so a flag VALUE is never
// mistaken for the verb (`kubectl --context foo get` must read as `get`).
const VALUE_FLAGS = new Set([
  '--context', '--kubeconfig', '--namespace', '-n', '--replicas', '--filename',
  '-f', '--output', '-o', '--selector', '-l', '--server', '--token', '--user',
  '--cluster', '--as', '--as-group', '--image', '--type', '--patch', '-p',
  '--timeout', '--grace-period', '--field-selector', '--container', '-c',
  '--from-literal', '--from-file', '--overrides', '--subresource',
])
const SHORT_VALUE_FLAGS = new Set([...VALUE_FLAGS].filter((f) => f.length === 2 && f[0] === '-' && f[1] !== '-'))

const basename = (p) => p.split('/').pop() ?? p
const isEnvAssignment = (t) => isAssignmentWord(t.text)
const tokenText = (t) => t.text
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const guardedPatterns = new Map()
const mentionsGuarded = (text, binaries) => {
  for (const binary of binaries) {
    let pattern = guardedPatterns.get(binary)
    if (pattern === undefined) {
      pattern = new RegExp(`(^|[^A-Za-z0-9_.-])${escapeRe(binary)}([^A-Za-z0-9_-]|$)`)
      guardedPatterns.set(binary, pattern)
    }
    if (pattern.test(text)) return true
  }
  return false
}

/** Split `--flag=value`, `-fvalue` or a bare flag name from a token. */
function splitFlagToken(tok, valueFlags) {
  const t = tok.text
  const eq = t.indexOf('=')
  if (eq !== -1) return { name: t.slice(0, eq), attached: true }
  if (t.startsWith('-') && !t.startsWith('--')) {
    const short = t.slice(0, 2)
    if (valueFlags.has(short) && t.length > 2) return { name: short, attached: true }
  }
  return { name: t, attached: false }
}

// Wrappers that prepend a command without changing what it does. Seeing one
// as a segment head means "keep looking", not "give up".
const WRAPPERS = new Set(['time', 'nice', 'nohup', 'sudo', 'doas', 'command', 'builtin', 'exec', 'stdbuf', 'setsid', 'chrt', 'ionice', 'taskset', 'timeout', 'env', 'coproc'])
// Shell reserved words that may prefix a command in the same segment.
const SHELL_PREFIXES = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{'])

// Wrapper flags that consume the following token, so the value is not
// mistaken for the command (`sudo -u root kubectl ...`). Most wrapper flags
// take no value; this maps the value-taking options from each utility's man
// page (sudo(8), doas(1), nice(1), timeout(1), env(1), ionice(1), taskset(1),
// chrt(1), exec(1p), time(1), stdbuf(1)).
const WRAPPER_VALUE_FLAGS = new Map([
  ['sudo', new Set(['-u', '--user', '-g', '--group', '-C', '--close-from', '-D', '--chdir', '-p', '--prompt', '-r', '--role', '-t', '--type', '-U', '--other-user', '-h', '--host'])],
  ['doas', new Set(['-u', '-C'])],
  ['nice', new Set(['-n', '--adjustment', '--nice'])],
  ['timeout', new Set(['-s', '--signal', '-k', '--kill-after'])],
  ['env', new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string'])],
  ['ionice', new Set(['-c', '--class', '-n', '--classdata', '-p', '--pid'])],
  ['taskset', new Set(['-c', '--cpu-list', '-p', '--pid'])],
  ['chrt', new Set(['-T', '--sched-runtime', '-D', '--sched-deadline', '-P', '--sched-period'])],
  ['exec', new Set(['-a'])],
  ['time', new Set(['-f', '--format', '-o', '--output'])],
  ['stdbuf', new Set(['-i', '--input', '-o', '--output', '-e', '--error'])],
])
// Wrappers that require positional arguments before the wrapped command.
const WRAPPER_POSITIONALS = new Map([['timeout', 1]])

/**
 * Read `--flag value` or `--flag=value` from a token list. pflag applies the
 * LAST occurrence of a repeated flag, so we keep scanning. `dynamic` reports
 * whether the final value came from a shell expansion.
 */
function flag(tokens, name) {
  let value
  let dynamic = false
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i].text
    if (t === name) {
      value = tokens[i + 1]?.text
      dynamic = tokens[i + 1]?.dynamic ?? false
      i++
      continue
    }
    if (t.startsWith(`${name}=`)) {
      value = t.slice(name.length + 1)
      dynamic = tokens[i].dynamic
    }
  }
  return { value, dynamic }
}

/**
 * Read the output format. Besides `-o X`, `-o=X` and `--output X`, pflag takes
 * the shorthand with its value attached (`-oyaml`) or after boolean
 * shorthands (`-Ao yaml`). Last occurrence wins, as in `flag()`.
 */
function outputFormat(tokens) {
  let value
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i].text
    if (t === '--output') { value = tokens[++i]?.text; continue }
    if (t.startsWith('--output=')) { value = t.slice('--output='.length); continue }
    const short = /^-[A-Za-z]*?o(.*)$/.exec(t)
    if (short) value = short[1] === '' ? tokens[++i]?.text : short[1].replace(/^=/, '')
  }
  return value
}

/**
 * `--dry-run` is a string flag with a pflag NoOptDefVal: a bare `--dry-run`
 * never consumes the next token and means client-side dry-run; only the
 * attached `--dry-run=value` form sets a mode. Last occurrence wins. Known
 * dry-run modes normalize to true; none/false/unknown/dynamic to false.
 */
const DRY_RUN_TRUE = new Set(['client', 'server', 'unchanged', 'true', 'True', 'TRUE', 't', 'T', '1'])

function dryRunValue(tokens) {
  let value = false
  for (const tok of tokens) {
    const t = tok.text
    if (t === '--dry-run') value = true
    else if (t.startsWith('--dry-run=')) {
      value = !tok.dynamic && DRY_RUN_TRUE.has(t.slice('--dry-run='.length))
    }
  }
  return value
}

/**
 * @param {string} command raw shell command as the model wrote it
 * @param {Set<string>} binaries guarded binary basenames, e.g. kubectl, k
 * @returns {{invocations: object[], ambiguous: boolean}}
 */
export function parseCommand(command, binaries) {
  return parseAt(command, binaries, 0, false)
}

function parseAt(command, binaries, depth, inheritedMention) {
  // Nesting already fails closed in scanSubstitution; bound recursion anyway.
  if (depth > 8) return { invocations: [], ambiguous: true }
  const text = String(command ?? '')
  const mentionsBinary = inheritedMention || mentionsGuarded(text, binaries)

  const { tokens, unterminated, opaque, substitutions, unquotedSubstitutions } = tokenize(text)
  // Unterminated syntax, complex substitutions and unquoted substitutions
  // outside assignment position remain opaque. A literal mention inside
  // another command's argument no longer triggers this by itself.
  if (mentionsBinary && (unterminated || opaque || unquotedSubstitutions.length > 0)) {
    return { invocations: [], ambiguous: true }
  }

  const invocations = []
  let ambiguous = false

  for (const seg of segments(tokens)) {
    let i = 0
    const env = {}
    let prefixUncertain = false
    let consumedWrapper = false
    // See through shell keywords, env assignments and pass-through wrappers
    // (`sudo kubectl ...`, `time k ...`, `timeout 30 kubectl ...`). Wrapper
    // flags consume their declared values; wrappers with positional arguments
    // before the command consume those too.
    while (i < seg.length) {
      const tok = seg[i]
      const redir = redirection(tok.text)
      if (redir) {
        i++
        if (!redir.targetAttached && i < seg.length) i++
        continue
      }
      if (isEnvAssignment(tok)) {
        const eq = tok.text.indexOf('=')
        env[tok.text.slice(0, eq)] = tok.text.slice(eq + 1)
        i++
        continue
      }
      if (!tok.dynamic && !tok.splittable && SHELL_PREFIXES.has(tok.text)) {
        i++
        continue
      }
      const base = basename(tok.text)
      if (tok.dynamic || tok.splittable || !WRAPPERS.has(base)) break
      consumedWrapper = true
      i++
      const valueFlags = WRAPPER_VALUE_FLAGS.get(base) ?? new Set()
      while (i < seg.length && seg[i].text.startsWith('-')) {
        const flagTok = seg[i]
        const { name: flagName, attached } = splitFlagToken(flagTok, valueFlags)
        if (flagTok.dynamic && flagTok.dynamicAt < flagName.length) prefixUncertain = true
        if (base === 'env' && (flagName === '-S' || flagName === '--split-string')) prefixUncertain = true
        i++
        if (valueFlags.has(flagName) && !attached) i++   // skip this flag's value
      }
      const positional = WRAPPER_POSITIONALS.get(base) ?? 0
      for (let n = 0; n < positional && i < seg.length; n++) {
        if (seg[i].text.startsWith('-')) break
        i++
      }
    }
    const head = seg[i]
    if (prefixUncertain && mentionsBinary) {
      ambiguous = true
      continue
    }
    if (head === undefined) continue
    if (head.dynamic || head.splittable) {
      if (mentionsBinary) ambiguous = true
      continue
    }
    const headBase = basename(head.text)
    const argsAfterHead = seg.slice(i + 1)
    const shellCommand = (headBase === 'sh' || headBase === 'bash') &&
      argsAfterHead.some((t) => !t.dynamic && /^-[A-Za-z]*c[A-Za-z]*$/.test(t.text))
    if (headBase === 'eval' || headBase === 'xargs' || shellCommand) {
      const argsCanHide = argsAfterHead.some((t) =>
        mentionsGuarded(t.text, binaries) || t.dynamic || t.splittable)
      if (mentionsBinary && (headBase === 'xargs' || argsCanHide)) {
        ambiguous = true
        continue
      }
    }
    if (!binaries.has(headBase)) {
      // A wrapper flag we do not know may have consumed the real command as
      // its value. If a guarded binary or another dynamic word sits later in
      // the same segment, the wrapper scan is off: treat the segment as opaque.
      if (consumedWrapper && mentionsBinary && seg.slice(i).some((t) => binaries.has(basename(t.text)) || t.dynamic)) {
        ambiguous = true
      }
      continue
    }
    // An unquoted expansion in a guarded command can split into extra argv
    // words, so keep the segment ambiguous instead of trusting its verb.
    if (seg.some((t) => t.splittable)) {
      ambiguous = true
      continue
    }

    // pflag stops flag parsing at `--`; for exec/cp, everything after it is
    // the remote command line, not kubectl flags.
    const afterDashDash = seg.slice(i + 1)
    const dd = afterDashDash.findIndex((t) => t.text === '--')
    const rest = dd === -1 ? afterDashDash : afterDashDash.slice(0, dd)
    const positional = []
    let dynamicArgs = false
    let dynamicInput = false
    let segmentAmbiguous = false
    for (let j = 0; j < rest.length; j++) {
      const tok = rest[j]
      const t = tok.text
      if (t.startsWith('-')) {
        const { name, attached } = splitFlagToken(tok, SHORT_VALUE_FLAGS)
        if (tok.dynamic && tok.dynamicAt < name.length) {
          segmentAmbiguous = true
          break
        }
        if (VALUE_FLAGS.has(name)) {
          const valueTok = attached ? tok : rest[j + 1]
          const valueDynamic = attached
            ? tok.dynamic && tok.dynamicAt >= name.length
            : valueTok?.dynamic
          if (name === '-f' || name === '--filename') {
            if (valueDynamic) dynamicInput = true
          }
          if (!attached) j++   // skip this flag's value
        }
        continue
      }
      positional.push(tok)
    }
    if (segmentAmbiguous) { ambiguous = true; continue }
    const [verbTok, subTok] = positional
    if (verbTok === undefined) { ambiguous = true; continue }
    if (verbTok.dynamic) { ambiguous = true; continue }
    if (subTok?.dynamic && verbTok.text === 'auth') { ambiguous = true; continue }
    if (positional.slice(1).some((t) => t.dynamic)) dynamicArgs = true
    const verb = verbTok.text
    const sub = subTok?.text

    const replicasRaw = flag(rest, '--replicas').value
    const rawInfo = flag(rest, '--raw')
    const hasRaw = rest.some((t) => t.text === '--raw' || t.text.startsWith('--raw='))
    invocations.push({
      verb,
      sub,
      // Every positional after the verb: `get cm/app secret/db` names two resources.
      args: positional.slice(1).map(tokenText),
      dynamicArgs,
      dynamicInput,
      context: flag(rest, '--context').value,
      kubeconfig: flag(rest, '--kubeconfig').value,
      // --server/--token bypass the kubeconfig entirely; any context the
      // resolver reads would describe the wrong cluster, so report none.
      serverOverride: flag(rest, '--server').value !== undefined || flag(rest, '--token').value !== undefined,
      // NaN for dynamic or non-numeric values; tierOf only denies an explicit 0.
      replicas: replicasRaw === undefined ? undefined : Number(replicasRaw),
      dryRun: dryRunValue(rest),
      prune: rest.some((t) => t.text === '--prune'),
      force: rest.some((t) => t.text === '--force'),
      output: outputFormat(rest),
      template: rest.some((t) => t.text === '--template' || t.text.startsWith('--template=')),
      // `config view --raw` is boolean; `get --raw <path>` takes an API path.
      raw: hasRaw ? (rawInfo.value ?? '') : undefined,
      rawDynamic: hasRaw && rawInfo.dynamic,
      // Inline `KUBECONFIG=... kubectl ...` overrides the ambient environment,
      // exactly as the shell would apply it.
      env,
    })
  }

  // A quoted `$(...)` is judged by recursively parsing its inner command:
  // a read-only substitution is safe, while one that mutates inherits its
  // verdict. An unquoted substitution in assignment position joins this list
  // because assignment values are not word-split; other unquoted or nested
  // substitutions stayed opaque above.
  for (const inner of substitutions) {
    const nested = parseAt(inner, binaries, depth + 1, mentionsBinary)
    invocations.push(...nested.invocations)
    // A binary mentioned inside a substitution that still yielded no
    // invocation means the inner parser missed a wrapper or shell construct.
    if (nested.ambiguous || (nested.invocations.length === 0 && mentionsGuarded(inner, binaries))) ambiguous = true
  }

  // A bare binary token as a segment head that yielded no invocation is
  // opaque. A mere mention in a non-head position (`grep -rn "kubectl
  // delete" runbooks/`) is not — reading about kubectl mutates nothing.
  if (!ambiguous && invocations.length === 0) {
    const bareHead = segments(tokens).some((seg) => {
      let i = 0
      while (i < seg.length && isEnvAssignment(seg[i])) i++
      return i < seg.length && binaries.has(basename(seg[i].text))
    })
    if (bareHead) ambiguous = true
  }
  return { invocations, ambiguous }
}
