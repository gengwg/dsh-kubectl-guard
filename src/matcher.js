// Parses a shell command string into kubectl invocations.
//
// Safety posture: this is a gate, so it must never under-report. Anything it
// cannot confidently read is reported as ambiguous, and the caller treats
// ambiguity as a mutation.

import { IRREVERSIBLE, REVERSIBLE, READ } from './verbs.js'

const OPERATORS = new Set(['&&', '||', '|&', '|', ';', '\n', '&'])
const isExpansionStart = (ch) => ch !== undefined && (ch === '{' || /[A-Za-z0-9_@*#?$!(-]/.test(ch))
const isAssignmentWord = (text) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(text)

// Redirections may precede the command word (`2>&1 kubectl ...`). Match an
// optional fd plus the operator and note whether the target is attached.
const REDIRECTION = /^(?:[0-9]+)?(&>>?|[<>]&|<>|>\||<<<?-?|<|>>?)(.*)$/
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

/**
 * Find the `)` that closes the parenthesis at `open`. `sure` is false when the
 * text between holds syntax with parentheses of its own that this does not
 * track (`case` arms, comments, heredocs, backticks).
 */
function closingParen(text, open) {
  let quote = null
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\\' && quote !== "'") { i++; continue }
    if (quote) { if (ch === quote) quote = null; continue }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '(') depth++
    else if (ch === ')' && --depth === 0) {
      const inner = text.slice(open + 1, i)
      return { end: i, inner, sure: !/(^|[\s;|&(])case\s|(^|\s)#|<<|`/.test(inner) }
    }
  }
  return null
}

const PROCESS_SUBSTITUTION = '/dev/fd/63'

/** Tokenize one command, honoring quotes so operators inside strings do not split it. */
function tokenize(text) {
  const tokens = []
  const substitutions = []
  const unquotedSubstitutions = []
  const processSubstitutions = []
  let opaque = false
  // Inside `${...}`, where `#` is an operator and not a comment.
  let braces = 0
  // Heredocs announced on this line; their bodies start at the next newline.
  const pending = []
  const heredocs = []
  let unclosedHeredoc = false
  let current = ''
  let quote = null
  let dynamic = false
  let splittable = false
  let dynamicAt = -1
  let redirTail = false
  // Lifetimes: `unquotedParen` belongs to the current word, is copied into the
  // token, and is cleared by push(). `atCommandStart` starts true, survives
  // assignments and redirections in push(), and is restored by operator().
  // `inArray` spans tokens from `NAME=(` to its closing `)` or an operator.
  let atCommandStart = true
  // Expansions inside an array literal are word-split, so they are not safe
  // assignment values.
  let inArray = false
  // Set on an unquoted `(` or `)` in the current word; quoted parens in
  // arguments stay literal. Tracks syntax the parser cannot safely guess.
  let unquotedParen = false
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
      if (atCommandStart && !assignment && redirection(current) === null) atCommandStart = false
      tokens.push({ text: current, dynamic, splittable, dynamicAt, unquotedParen })
      current = ''
      dynamic = false
      splittable = false
      dynamicAt = -1
      unquotedParen = false
    }
    redirTail = false
  }
  const operator = (text) => {
    tokens.push({ text, op: true, dynamic: false, splittable: false, dynamicAt: -1, unquotedParen: false })
    redirTail = false
    atCommandStart = true
    inArray = false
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
    if (ch === '\\') {
      const eol = /^\\\r?\n/.exec(text.slice(i, i + 3))
      if (eol) { i += eol[0].length - 1; continue }
      current += text[++i] ?? ''; redirTail = false; continue
    }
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
    // A comment runs to the end of the line; an apostrophe in it is not a quote.
    if (ch === '#' && braces === 0 && current === '' && (i === 0 || /[\s;&|()]/.test(text[i - 1]))) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++
      continue
    }
    // Heredoc bodies are data, so they leave the token stream; parseAt() reads
    // them only when something on the line could run them.
    // `(( 1 << x ))` is arithmetic: `<<` is a shift there, not a heredoc.
    if (ch === '(' && current === '' && text[i + 1] === '(') {
      const arithmetic = /^\(\([^()'"`$\n]*\)\)/.exec(text.slice(i, i + 200))
      // It ends a command: `for ((;;)) do cmd` needs no `;` before `do`.
      if (arithmetic) { push(); operator(';'); i += arithmetic[0].length - 1; continue }
    }
    // `<(cmd)` is one argument of the outer command, whose flags go on after it.
    if ((ch === '<' || ch === '>') && text[i + 1] === '(') {
      const sub = closingParen(text, i + 1)
      if (sub === null || !sub.sure) opaque = true
      if (sub !== null) {
        processSubstitutions.push(sub.inner)
        current += PROCESS_SUBSTITUTION
        redirTail = false
        i = sub.end
        continue
      }
    }
    // `$[1 << 2]` is bash's old arithmetic.
    if (ch === '$' && text[i + 1] === '[') opaque = true
    if (ch === '$' && text[i + 1] === '{') braces++
    else if (ch === '}' && braces > 0) { braces--; current += ch; redirTail = false; continue }
    if (ch === '<' && text[i + 1] === '<' && text[i + 2] !== '<' && text[i - 1] !== '<') {
      const m = /^<<(-?)[ \t]*((?:'[^']*'|"[^"]*"|\\.|[^\s;&|<>()'"\\])+)/.exec(text.slice(i))
      if (m) {
        push()
        // Any quoting in the delimiter makes the body literal.
        pending.push({ delim: m[2].replace(/['"\\]/g, ''), tabs: m[1] === '-', live: !/['"\\]/.test(m[2]), at: tokens.length })
        i += m[0].length - 1
        continue
      }
    }
    if ((ch === '{' || ch === '}') && current === '' && (i === 0 || /[\s;&|()]/.test(text[i - 1])) && (i + 1 >= text.length || /[\s;&|)]/.test(text[i + 1]))) { operator(ch); continue }
    if (ch === '"' || ch === "'") { quote = ch; redirTail = false; continue }
    if (ch === '$' && text[i + 1] === '(') {
      const sub = scanSubstitution(text, i)
      if (sub === null) { opaque = true; noteExpansion(); current += ch; redirTail = false; continue }
      const assignment = assignmentWord()
      const safeAssignment = assignment && !inArray
      noteExpansion(!safeAssignment)
      current += '$()'
      redirTail = false
      if (!sub.simple) opaque = true
      else if (safeAssignment) substitutions.push(sub.inner)
      else unquotedSubstitutions.push(sub.inner)
      i = sub.end
      continue
    }
    if (ch === ' ' || ch === '\t') { push(); continue }
    if (ch === '(' && atCommandStart && /^[A-Za-z_][A-Za-z0-9_]*=$/.test(current)) { unquotedParen = true; inArray = true }
    else if (ch === ')' && inArray) { unquotedParen = true; inArray = false }
    else if (ch === '(' || ch === ')') { push(); operator(ch); continue }
    if (ch === '\n' && pending.length > 0) {
      push(); operator('\n')
      let at = i + 1
      for (const { delim, tabs, live, at: opener } of pending) {
        const lines = []
        let closed = false
        while (at <= text.length) {
          const nl = text.indexOf('\n', at)
          const line = text.slice(at, nl === -1 ? text.length : nl)
          at = nl === -1 ? text.length + 1 : nl + 1
          if ((tabs ? line.replace(/^\t+/, '') : line) === delim) { closed = true; break }
          lines.push(line)
        }
        // Never closed: more likely misread (`(( 1 << 2 ))`) than a real heredoc.
        if (!closed) unclosedHeredoc = true
        heredocs.push({ body: lines.join('\n'), live, at: opener })
      }
      pending.length = 0
      i = at - 1
      continue
    }
    const pair = text.slice(i, i + 2)
    if (OPERATORS.has(pair)) { push(); operator(pair); i++; continue }
    // `>&`, `<&`, `&>` and `>|` are redirections, not `&`/`|` operators.
    if (ch === '&' && text[i + 1] === '>') { push(); current += ch; redirTail = false; continue }
    if ((ch === '&' || ch === '|') && redirTail) {
      current += ch
      redirTail = false
      continue
    }
    if (OPERATORS.has(ch)) { push(); operator(ch); continue }
    if (ch === '$' && isExpansionStart(text[i + 1])) noteExpansion(!assignmentWord() || inArray)
    current += ch
    redirTail = ch === '>' || ch === '<'
  }
  push()
  return { tokens, unterminated: quote !== null || unclosedHeredoc || pending.length > 0 || braces > 0, opaque, substitutions, unquotedSubstitutions, processSubstitutions, heredocs }
}

/** Split a token stream into command segments on shell operators. */
function segments(tokens) {
  const out = [[]]
  for (const t of tokens) {
    if (t.op) out.push([])
    else out[out.length - 1].push(t)
  }
  return out.filter((s) => s.length > 0)
}

/** Segments with the operators immediately before and after each one. */
function segmentsWithOperators(tokens) {
  const out = []
  let seg = []
  let before = null
  for (const [at, t] of tokens.entries()) {
    if (t.op) {
      if (seg.length > 0) {
        out.push({ tokens: seg, before, after: t.text, end: at })
        seg = []
      }
      before = t.text
    } else {
      seg.push(t)
    }
  }
  if (seg.length > 0) out.push({ tokens: seg, before, after: null, end: tokens.length })
  return out
}

const GROUPING = new Set(['(', ')', '{', '}', '!', 'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'select', 'coproc'])
// Commands that only print what they read.
const PRINTS = new Set(['cat', 'grep', 'egrep', 'fgrep', 'rg', 'head', 'tail', 'wc', 'cut', 'tr', 'jq', 'diff', 'echo', 'printf', 'true', ':', 'gh', 'glab'])
const COPIES = new Set(['dd', 'uniq', 'cp', 'mv', 'ln', 'install', 'tee', 'sort', 'sed', 'awk', 'gawk', 'mawk', 'tar', 'rsync', 'scp'])
const REDIRECT = /^(?:\d+|\{\w+\})?(&>>?|<>|<&?|>>|>\||>&?)(.*)$/s
const DOCUMENT = /\.(?:md|markdown|mdx|txt|rst|adoc)$/i
const DOCUMENT_TOOL = /^(?:prettier|markdownlint(?:-cli2?)?|mdformat|remark|doctoc|vale|cspell|codespell|pandoc|code|open|xdg-open)$/
const SHELL_WORD = /(?:^|[^\w.-])(?:sh|bash|zsh|dash|ksh|mksh|ash|fish|busybox|pwsh|source|eval|xargs)(?![\w-])|(?:^|\s)\.\s/

/**
 * Whether a heredoc is only text: printed, or written to a document that
 * nothing else on the line runs. There are too many ways to run a file to list
 * them, so anything else counts as text that the line may run.
 */
function heredocIsText(at, segmentList, tokens, nested) {
  const own = segmentList.findIndex((s) => at <= s.end)
  // Inside a group or a loop, or after `exec > file`, the output can go anywhere.
  if (own === -1 || tokens.slice(0, at + 1).some((t) => GROUPING.has(t.text))) return false
  if (segmentList.some((s) => s.reads !== undefined && s.head === undefined)) return false
  let end = own
  while (/^\|&?$/.test(segmentList[end].after ?? '') && end + 1 < segmentList.length) end++

  const files = new Set()
  const directories = new Set()
  const document = (t) => {
    if (t === undefined || t.dynamic || t.splittable || /[*?[{~]/.test(t.text) || !DOCUMENT.test(t.text)) return false
    // A directory is another way to name the file.
    const path = t.text.split('/')
    files.add(path.pop())
    for (const part of path) if (!/^\.{0,2}$/.test(part)) directories.add(part)
    return true
  }
  for (const [i, { tokens: seg, head, args, before }] of segmentList.slice(own, end + 1).entries()) {
    if ((i > 0 && !/^\|&?$/.test(before)) || seg.some((t) => GROUPING.has(t.text))) return false
    const prints = PRINTS.has(head) || (head === 'git' && args.some((a) => /^(?:commit|tag|notes)$/.test(a)))
    if (!prints && head !== 'tee') return false
    for (let i = 0; i < seg.length; i++) {
      const [, op, attached] = REDIRECT.exec(seg[i].text) ?? []
      if (op === undefined) {
        if (seg[i].text.includes(PROCESS_SUBSTITUTION)) return false
        if (head === 'tee' && basename(seg[i].text) !== 'tee' && !seg[i].text.startsWith('-') && !document(seg[i])) return false
        continue
      }
      const target = attached === '' ? seg[++i] : { ...seg[i], text: attached }
      if (op.startsWith('<') && op !== '<>') continue
      if (op.endsWith('&') && /^[12]$/.test(target?.text)) continue
      if (!/^\/dev\/(?:null|stdout|stderr|tty)$/.test(target?.text) && !document(target)) return false
    }
  }
  if (files.size === 0) return true
  if (files.size + directories.size > 50 || tokens.some((t) => t.op && t.text === '&')) return false

  const any = (set) => [...set].map(escapeRe).join('|')
  const file = new RegExp(`(?:^|[^\\w.-])(?:(?:${any(files)})(?![\\w-])|(?:${any(directories) || '(?!)'})/*(?=$|[\\s"';)]))`)
  const mayName = (text) => /[*?[]/.test(text) || file.test(text)
  if (nested.some((inner) => inner.includes('$') || mayName(inner))) return false
  const names = (t) => t.dynamic || t.splittable || mayName(t.text)
  return !segmentList.some(({ tokens: seg, head, args, before, after }, i) => (i < own || i > end) && (head === 'find' || seg.some(names)) && (
    /^\|&?$/.test(before ?? '') || /^\|&?$/.test(after ?? '') || COPIES.has(head) || (head === 'git' && args.includes('mv')) || SHELLS.has(head) || INTERPRETER.test(head) ||
    file.test(head ?? '') || seg.some((t) => REDIRECT.test(t.text) || SHELL_WORD.test(t.text)) ||
    // An unknown command may run what it is given: `parallel :::: commands.txt`.
    (!INERT.has(head) && !seg.some((t) => DOCUMENT_TOOL.test(basename(t.text))))))
}

const ARRAY_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=\(/
const ARRAY_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\[@\]\}$/
// A scalar that is assigned or looped over with a literal word, or referenced
// by a simple expansion, is safe to treat as one argv word. The value itself
// stays dynamic so its context cannot become local by accident.
const SCALAR_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s
const PARAMETER_REFERENCE = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g
const SAFE_SINGLE_VALUE = /^[A-Za-z0-9._:@/=+-]+$/
// A tracked array assignment must stand alone as a statement (start or end,
// `;`, newline); other separators could run or skip it in another context.
const ARRAY_SAFE_SEPARATOR = (op) => op === null || op === ';' || op === '\n'
// Shell keywords and builtins that change control flow or can mutate shell
// state in an array context. Command wrappers are resolved after expansion.
const ARRAY_DISALLOWED_WORDS = new Set([
  'if', 'then', 'elif', 'else', 'fi', 'for', 'while', 'until', 'do', 'done',
  'case', 'esac', 'select', 'function', '{', '}', '!', 'coproc',
  'unset', 'read', 'readarray', 'mapfile', 'declare', 'typeset', 'local',
  'export', 'readonly', 'set', 'shopt', 'source', '.', 'eval', 'trap', 'let',
  'alias', 'printf', 'getopts', 'hash', 'builtin', 'command',
])

/**
 * Read a standalone literal array assignment (`C=(--context x)`). Returns
 * null for anything else, so the caller falls back to normal parsing.
 */
function readArrayAssignment(seg) {
  if (seg.length === 0) return null
  const first = seg[0]
  const match = ARRAY_ASSIGNMENT.exec(first.text)
  if (match === null) return null
  if (seg.length === 1) {
    if (!first.text.endsWith(')')) return null
  } else if (first.text.endsWith(')') || !seg[seg.length - 1].text.endsWith(')')) {
    return null
  }
  const elements = []
  for (let i = 0; i < seg.length; i++) {
    const tok = seg[i]
    const start = i === 0 ? match[0].length : 0
    const end = i === seg.length - 1 ? tok.text.length - 1 : tok.text.length
    const text = tok.text.slice(start, end)
    if (text === '') {
      if (seg.length === 1) return { name: match[1], elements }
      if (i === 0 || i === seg.length - 1) continue
      // Tokenizer never emits an interior empty word. Reject this as a
      // literal array; arraysAllowed() sees its unquoted parens and disables
      // array expansion, so guarded references later stay ambiguous.
      return null
    }
    const dynamicAt = tok.dynamic ? Math.max(0, tok.dynamicAt - start) : -1
    elements.push({ ...tok, text, dynamicAt })
  }
  return { name: match[1], elements }
}

/** Replace a quoted `${C[@]}` reference with the array's known literal words. */
function expandArrayReferences(seg, arrays) {
  const out = []
  for (const tok of seg) {
    const match = tok.dynamic && !tok.splittable ? ARRAY_REFERENCE.exec(tok.text) : null
    const elements = match === null ? undefined : arrays.get(match[1])
    if (elements === undefined) out.push(tok)
    else out.push(...elements)
  }
  return out
}

/** A literal `for VAR in a b` head whose list is all safe single words. */
function readSafeForHead(seg, after) {
  if (seg.length < 4 || seg[0].text !== 'for' || seg[2].text !== 'in') return null
  if (seg[1].dynamic || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(seg[1].text)) return null
  if (after !== ';' && after !== '\n') return null
  for (const tok of seg.slice(3)) {
    if (tok.dynamic || tok.splittable || tok.unquotedParen || !SAFE_SINGLE_VALUE.test(tok.text)) return null
  }
  return seg[1].text
}

/**
 * Stop treating `$NAME` as word-splittable when NAME is known to hold a safe
 * single word. Keep the token dynamic: the value is not statically trusted as
 * a local context, only as one argv word.
 */
function relaxSafeExpansions(seg, safeVars) {
  if (safeVars.size === 0) return seg
  return seg.map((tok) => {
    if (!tok.dynamic || !tok.splittable) return tok
    if (tok.text.includes('$(') || tok.text.includes('`')) return tok
    // Only an expansion attached to a literal flag (`--context=$C`, `-n$NS`)
    // is safe to relax. A standalone expansion can become a flag name or the
    // verb itself once the shell expands it.
    const first = tok.text.indexOf('$')
    if (first <= 0 || !tok.text.startsWith('-')) return tok
    let saw = false
    let safe = true
    const rest = tok.text.replace(PARAMETER_REFERENCE, (match, braced, plain) => {
      saw = true
      if (!safeVars.has(braced ?? plain)) safe = false
      return ''
    })
    if (!saw || !safe || rest.includes('$')) return tok
    return { ...tok, splittable: false }
  })
}

function arraysAllowed(tokens, segmentList) {
  for (const t of tokens) {
    // Pipes are fine for ordinary references (external stages do not mutate
    // shell state); standalone array assignments still reject them below.
    if (t.op && t.text !== ';' && t.text !== '\n' && t.text !== '|') return false
  }
  for (const { tokens: seg, before, after } of segmentList) {
    if (readArrayAssignment(seg) !== null) {
      if (!ARRAY_SAFE_SEPARATOR(before) || !ARRAY_SAFE_SEPARATOR(after)) return false
      continue
    }
    for (const t of seg) {
      if (t.unquotedParen || ARRAY_DISALLOWED_WORDS.has(t.text)) return false
    }
  }
  return true
}

/** `command -v`/`-V` only prints the command path; it never executes it. */
function commandIsQuery(seg, index) {
  for (let i = index + 1; i < seg.length; i++) {
    const text = seg[i].text
    if (text === '--') return false
    if (!text.startsWith('-')) return false
    if (/^-[A-Za-z]*[vV][A-Za-z]*$/.test(text)) return true
  }
  return false
}

// Flags that consume the following token. Needed so a flag VALUE is never
// mistaken for the verb (`kubectl --context foo get` must read as `get`).
const VALUE_FLAGS = new Set([
  '--context', '--kubeconfig', '--namespace', '-n', '--replicas', '--filename',
  '-f', '--output', '-o', '--selector', '-l', '--server', '--token', '--user',
  '--cluster', '--as', '--as-group', '--image', '--type', '--patch', '-p',
  '--timeout', '--grace-period', '--field-selector', '--container', '-c',
  '--from-literal', '--from-file', '--overrides', '--subresource',
  '-s', '-v', '--v', '--vmodule', '--as-uid', '--as-user-extra', '--cache-dir', '--certificate-authority',
  '--client-certificate', '--client-key', '--kuberc', '--log-flush-frequency', '--password', '--username',
  '--profile', '--profile-output', '--request-timeout', '--tls-server-name',
])
const SHORT_VALUE_FLAGS = new Set([...VALUE_FLAGS].filter((f) => f.length === 2 && f[0] === '-' && f[1] !== '-'))

const basename = (p) => p.split('/').pop() ?? p
const isEnvAssignment = (t) => isAssignmentWord(t.text)
const tokenText = (t) => t.text
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const guardedPatterns = new Map()
// A one- or two-letter name such as `k` is also an everyday variable name, so
// by itself it is no mention. It has to stand where a command would and not
// read as an expression (`for k in`, `k = 1`), or be followed by a verb.
const VERBS = [...IRREVERSIBLE, ...REVERSIBLE, ...READ].join('|')
const shortNamePattern = (name) => new RegExp(
  `(?:^|[\\n;&|({!'"\`/]|\\b(?:sudo|exec|env|then|do|else|xargs|command|time)[ \\t])[ \\t]*${name}[ \\t]+(?!(?:in|not|and|or|is|if|for|else)\\b|[=<>+*/,)%!:?&|;-]\\s|=)\\S` +
  `|(?:^|[^A-Za-z0-9_.-])${name}[ \\t]+(?:-\\S+[ \\t]+(?:[^-\\s]\\S*[ \\t]+)?){0,8}(?:${VERBS})(?![A-Za-z0-9_-])` +
  // `K=k; $K delete ...`
  `|=['"]?${name}['"]?(?=[\\s;&|]|$)`)
const mentionsGuarded = (text, binaries) => {
  for (const binary of binaries) {
    let pattern = guardedPatterns.get(binary)
    if (pattern === undefined) {
      pattern = binary.length <= 2
        ? shortNamePattern(escapeRe(binary))
        : new RegExp(`(^|[^A-Za-z0-9_.-])${escapeRe(binary)}([^A-Za-z0-9_-]|$)`)
      guardedPatterns.set(binary, pattern)
    }
    if (pattern.test(text)) return true
  }
  return false
}

// `kubectl delete`, `"kubectl", "delete"` or `kubectl --context x delete` in
// the arguments of a command we do not know: it may run them. A bare name
// (`vim kubectl.md`, `--name kubectl`) and a read that prints no secrets are
// left alone, as they would be on a line of their own.
const runPatterns = new Map()
const VERB_WORD = new RegExp(`^(${VERBS}|run|debug|certificate|attach)(?![A-Za-z0-9_-])`, 'i')
/** The verb after any flags, or undefined when the first word is not a verb. */
function launchedVerb(words) {
  let i = 0
  while (words[i]?.startsWith('-')) {
    const { name, attached } = splitFlagToken({ text: words[i] }, SHORT_VALUE_FLAGS)
    i += !attached && VALUE_FLAGS.has(name) ? 2 : 1
    // After a flag we do not know, a word that is no verb is taken as its value.
    if (!attached && !VALUE_FLAGS.has(name) && words[i] !== undefined && !words[i].startsWith('-') && !VERB_WORD.test(words[i])) i++
  }
  return VERB_WORD.exec(words[i] ?? '')?.[1].toLowerCase()
}
const mayRunGuarded = (text, binaries) => {
  for (const binary of binaries) {
    let pattern = runPatterns.get(binary)
    if (pattern === undefined) {
      const short = binary.length <= 2
      // Between words: spaces, or the quotes and commas of an argument list. A
      // bare comma after a short name is a list of columns, not a command.
      const gap = short ? `(?:\\s+["']?|["']\\s*,\\s*["'])` : `(?:[\\s'"\\\\]|(?<=[\\s'"\\\\]),|,(?=[\\s'"\\\\]))+`
      pattern = {
        gap: new RegExp(gap),
        start: new RegExp(`(?:^|[^A-Za-z0-9_.-])${escapeRe(binary)}(?:\\.exe|:[\\w.-]+)?${gap}(?=\\S)`, 'gi'),
        // A short name with a flag kubectl does not have is some other word.
        flag: short ? /^(?:--(?:context|kubeconfig|namespace)\b|-n)/ : /^-/,
      }
      runPatterns.set(binary, pattern)
    }
    for (const { 0: start, index } of text.matchAll(pattern.start)) {
      const words = text.slice(index + start.length, index + start.length + 2000).split(pattern.gap)
      const verb = launchedVerb(words)
      if (verb === undefined && !words[0].startsWith('$') && !pattern.flag.test(words[0])) continue
      if (!READ.has(verb) || verb === 'config' || verb === 'auth' || /secret|--raw/i.test(text)) return true
    }
  }
  return false
}
// Inline code is data to its interpreter unless it can start a process.
const INTERPRETER = /^(?:python[\d.]*|node|deno|bun|perl|ruby|php|lua)$/
const STARTS_PROCESS = /exec|spawn|system|subprocess|popen|\bpty\b|\bqx\b/i
const BACKTICK_RUNS = /^(?:perl|ruby|php)$/
const startsProcess = (code, backticks) => STARTS_PROCESS.test(code) || (backticks && code.includes('`'))

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish', 'busybox', 'pwsh', 'powershell', 'source', '.'])
// Commands whose arguments are data. Anything else that names a guarded binary may run it.
const INERT = new Set([
  'echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'git', 'gh', 'glab', 'which', 'whereis', 'type',
  'man', 'cat', 'bat', 'less', 'head', 'tail', 'ls', 'stat', 'file', 'readlink', 'realpath', 'sed', 'jq', 'yq',
  'cut', 'sort', 'uniq', 'tr', 'wc', 'tee', 'diff', 'test', '[', '[[', 'cd', 'mkdir', 'touch', 'cp', 'mv', 'ln',
  'rm', 'chmod', 'chown', 'install', 'tar', 'curl', 'wget', 'export', 'unalias', 'hash', 'apt', 'apt-get', 'dnf',
  'yum', 'pacman', 'brew', 'pip', 'pgrep', 'pkill', 'ps', 'case', 'for', 'select', 'true', 'false', ':', 'complete',
  'date', 'pwd', 'sleep', 'whoami', 'id', 'hostname', 'uname', 'basename', 'dirname', 'df', 'du', 'free', 'uptime', 'seq',
  'set', 'shift', 'return', 'exit', 'wait', 'sync', 'sha256sum', 'md5sum', 'cmp', 'comm', 'nl', 'tac',
])
// GNU sed runs the result of `s/a/b/e`.
const SED_RUNS_RESULT = /(?:^|[\s;{}!$/,0-9IM])s([^\w\s\\])(?:\\.|(?!\1)[^\\])*\1(?:\\.|(?!\1)[^\\])*\1[gpimIM0-9]*e/s
// The parts of the arguments that git and GNU sed run as a command.
function argumentsRun(base, argTexts) {
  if (base === 'sed') {
    return argTexts.map((t) => t.replace(/^(?:-[A-Za-z]*e|--expression=)/, '')).filter((t) => /(?:^|[0-9$;{}/,!IM\s])e(?:\s|$)/.test(t) || SED_RUNS_RESULT.test(t))
  }
  if (base !== 'git') return []
  // `-c alias.x=!cmd`, `-c core.pager=cmd` and the like; `-c user.name=x` is data.
  const settings = argTexts.flatMap((t, i) => {
    const setting = argTexts[i - 1] === '-c' && /^(?:alias\.|[^=]*(?:pager|editor|command|external|helper|textconv|program|hookspath|cmd)[^=]*=)/i.test(t)
    return setting ? [t.slice(t.indexOf('=') + 1)] : []
  })
  const runs = (argTexts.includes('submodule') && argTexts.includes('foreach')) || (argTexts.includes('bisect') && argTexts.includes('run')) ||
    (argTexts.includes('rebase') && argTexts.some((t) => /^(?:-[a-z]*x|--exec(?:=|$))/.test(t)))
  return runs ? [...settings, argTexts.map((t) => t.replace(/^-[a-z]*x(?=.)/, '')).join(' ')] : settings
}
// A plain program name in a setting (`core.pager=cat`) runs nothing of ours.
const isPlainSetting = (t) => /^(?:[\w-]*|\/dev\/null)$/.test(t) && !SHELLS.has(t)
// awk only runs a command through system() or a pipe inside its program.
const isInert = (base, argTexts) => (base === 'find' ? findIsInert(argTexts) : INERT.has(base) && argumentsRun(base, argTexts).every((t) => base === 'git' && isPlainSetting(t))) ||
  (/^[gmn]?awk$/.test(base) && !argTexts.some((t) => /system\s*\(|\|/.test(t)))
// find is as harmless as what it runs. The commands of a nested find are later
// in the same list, so each one is looked at once.
function findIsInert(argTexts) {
  const runs = argTexts.flatMap((t, i) => (/^-(exec|execdir|ok|okdir)$/.test(t) ? [i + 1] : []))
  return runs.length <= 20 && runs.every((i) => {
    const base = basename(argTexts[i] ?? '')
    return base === 'find' || isInert(base, argTexts.slice(i + 1))
  })
}
// A shell that runs here, as this user, with this environment.
const isLocalShell = (base) => SHELLS.has(base) && base !== 'busybox'
const isRetarget = (base, args) => ['kubectx', 'kubie', 'kubeswitch', 'source', '.'].includes(base) ||
  (base === 'aws' && args.includes('update-kubeconfig')) || (['gcloud', 'az'].includes(base) && args.includes('get-credentials')) ||
  (base === 'doctl' && args.includes('kubeconfig')) || (base === 'tsh' && args.includes('kube'))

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
const SHELL_PREFIXES = new Set(['function', 'do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{'])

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
  const failClosed = () => ({ invocations: [], ambiguous: true, unresolvedMention: false, reads: new Set(['unknown']) })
  if (depth > 8) return failClosed()
  const text = String(command ?? '')
  const mentionsBinary = inheritedMention || mentionsGuarded(text, binaries) || mentionsGuarded(text.replace(/\\\r?\n/g, ''), binaries)

  const { tokens, unterminated, opaque, substitutions, unquotedSubstitutions, processSubstitutions, heredocs } = tokenize(text)
  if (mentionsBinary && heredocs.some((h) => h.live && /`|\$\(/.test(h.body.replace(/\\./g, '')) && mentionsGuarded(h.body, binaries))) return failClosed()
  // Unterminated syntax, opaque constructs (complex substitutions, active
  // backticks) and unquoted substitutions outside assignment position fail
  // closed.
  if (mentionsBinary && (unterminated || opaque || unquotedSubstitutions.length > 0)) {
    return failClosed()
  }

  const invocations = []
  let ambiguous = false
  let unresolvedMention = false
  const segmentList = segmentsWithOperators(tokens)
  let arrays = arraysAllowed(tokens, segmentList) ? new Map() : null
  const safeVars = new Set()
  // Set once the line may have pointed kubectl somewhere else. An assignment
  // seen earlier is never trusted to make a context local: it may sit in a
  // subshell, in a branch not taken, or not be exported.
  let retargeted = false

  for (const segment of segmentList) {
    const { tokens: rawSeg, before, after } = segment
    // Shell control flow and variable mutation can invalidate a single-word
    // assumption; drop it for every later segment when one is present.
    if (rawSeg.some((t) => t.unquotedParen ||
      ((ARRAY_DISALLOWED_WORDS.has(t.text) || GROUPING.has(t.text)) &&
        !['for', 'do', 'done'].includes(t.text)))) {
      safeVars.clear()
    }
    if (arrays !== null) {
      const array = readArrayAssignment(rawSeg)
      if (array !== null) {
        if (rawSeg.some((t) => mentionsGuarded(t.text, binaries))) unresolvedMention = true
        if (ARRAY_SAFE_SEPARATOR(before) && ARRAY_SAFE_SEPARATOR(after)) arrays.set(array.name, array.elements)
        // A non-standalone assignment (pipeline, background) means the
        // tracking model no longer matches; stop trusting arrays globally.
        else arrays = null
        continue
      }
      if (rawSeg.some((t) => {
        const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?=/.exec(t.text)
        return match !== null && arrays.has(match[1])
      })) {
        // Scalar, element or append assignment to a tracked array: disable
        // tracking globally for the rest of the command rather than reuse
        // stale elements.
        arrays = null
      }
    }
    const scalarToken = rawSeg.length === 1 ? rawSeg[0] : null
    const scalarMatch = scalarToken !== null ? SCALAR_ASSIGNMENT.exec(scalarToken.text) : null
    if (scalarMatch !== null) {
      if (!scalarToken.dynamic && !scalarToken.splittable && !scalarToken.unquotedParen &&
        ARRAY_SAFE_SEPARATOR(before) && ARRAY_SAFE_SEPARATOR(after) &&
        SAFE_SINGLE_VALUE.test(scalarMatch[2])) safeVars.add(scalarMatch[1])
      else safeVars.delete(scalarMatch[1])
    }
    if (rawSeg[0]?.text === 'for') {
      const name = readSafeForHead(rawSeg, after)
      if (name !== null) safeVars.add(name)
    }
    const expandedSeg = arrays === null ? rawSeg : expandArrayReferences(rawSeg, arrays)
    const seg = relaxSafeExpansions(expandedSeg, safeVars)
    let i = 0
    const env = {}
    let sudo = false
    let prefixUncertain = false
    let consumedWrapper = false
    let queryOnly = false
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
      if (base === 'command' && commandIsQuery(seg, i)) { queryOnly = true; break }
      consumedWrapper = true
      if (base === 'sudo' || base === 'doas') sudo = true
      if (base === 'env' && seg.some((t) => /^(-u|--unset=?)?KUBECONFIG$/.test(t.text))) retargeted = true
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
    // A command -v/-V segment never executes its arguments, so its guarded
    // mentions are accounted for here rather than left in unresolvedMention;
    // execution after a separator is a separate segment and is still inspected.
    if (queryOnly) continue
    if (seg.some((t) => mentionsGuarded(t.text, binaries))) unresolvedMention = true
    const head = seg[i]
    if (prefixUncertain && mentionsBinary) {
      ambiguous = true
      continue
    }
    if (head === undefined) {
      if (env.KUBECONFIG !== undefined) retargeted = true
      if (consumedWrapper) segment.reads = 'unknown'   // `sudo -i`
      continue
    }
    if (head.dynamic || head.splittable) {
      if (mentionsBinary) ambiguous = true
      continue
    }
    const headBase = basename(head.text)
    const argsAfterHead = seg.slice(i + 1)
    const argTexts = argsAfterHead.map(tokenText)
    if (['export', 'declare', 'typeset', 'readonly', 'local', 'unset'].includes(headBase) &&
      argTexts.some((t) => /^KUBECONFIG(\+?=|$)/.test(t))) retargeted = true
    if (isRetarget(headBase, argTexts)) retargeted = true
    segment.head = headBase
    segment.args = argTexts
    // What this command would do with a heredoc: run it here, run it as code, or,
    // for a command we do not know, perhaps run it on another host or as root.
    if (isLocalShell(headBase) && !sudo && env.KUBECONFIG === undefined) segment.reads = 'shell'
    else if (INTERPRETER.test(headBase)) segment.reads = startsProcess(argTexts.join(' '), BACKTICK_RUNS.test(headBase)) ? 'unknown' : 'code'
    else if (!binaries.has(headBase) && !isInert(headBase, argTexts)) segment.reads = 'unknown'
    if (SHELLS.has(headBase) && mentionsBinary && argTexts.some((t) => t.includes(PROCESS_SUBSTITUTION))) { ambiguous = true; continue }
    if (SHELLS.has(headBase) && (before === '|' || before === '|&') && mentionsBinary && !argTexts.some((t) => !t.startsWith('-'))) { ambiguous = true; continue }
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
      if (isInert(headBase, argTexts)) continue
      const run = argumentsRun(headBase, argTexts)
      const argText = (run.length > 0 ? run : argTexts).join(' ')
      const dataOnly = INTERPRETER.test(headBase) && !startsProcess(argText, BACKTICK_RUNS.test(headBase))
      if ((!dataOnly && mayRunGuarded(argText, binaries)) || /^(kubectl|kubecolor)(\.exe)?$/i.test(headBase.split('\\').pop())) { ambiguous = true; continue }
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
    if (seg.some((t) => t.splittable || (t.dynamic && /\$\{[^}]*\[@\]\}/.test(t.text)))) {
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
    if (['exec', 'run', 'debug', 'attach'].includes(verb)) segment.reads = 'unknown'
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
      serverOverride: ['--server', '-s', '--token', '--cluster'].some((f) => flag(rest, f).value !== undefined) ||
        rest.some((t) => /^-s./.test(t.text)),
      contextUnknown: retargeted || sudo,
      // NaN for dynamic or non-numeric values; tierOf only denies an explicit 0.
      replicas: replicasRaw === undefined ? undefined : Number(replicasRaw),
      dryRun: dryRunValue(rest),
      prune: rest.some((t) => /^--prune(=|$)/.test(t.text) && !/=(false|0|f)$/i.test(t.text)),
      force: rest.some((t) => /^--force(=|$)/.test(t.text) && !/=(false|0|f)$/i.test(t.text)),
      flatten: rest.some((t) => /^--flatten(=|$)/.test(t.text) && !/=(false|0|f)$/i.test(t.text)),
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
  const takeNested = (nested, elsewhere = false) => {
    invocations.push(...nested.invocations.map((inv) => (
      { ...inv, contextUnknown: inv.contextUnknown || retargeted || elsewhere })))
    if (nested.ambiguous) ambiguous = true
  }
  // What commands inside `$(...)` and `<(...)` would do with a file.
  const nestedReads = new Set()
  for (const inner of substitutions) {
    const nested = parseAt(inner, binaries, depth + 1, mentionsBinary)
    takeNested(nested)
    for (const r of nested.reads) nestedReads.add(r)
    // A nested parse with no invocation defers to its own unresolvedMention
    // signal; query-only segments (`command -v`) leave it false.
    if (nested.invocations.length === 0 && nested.unresolvedMention) ambiguous = true
  }
  for (const inner of processSubstitutions) {
    const nested = parseAt(inner, binaries, depth + 1, mentionsBinary)
    takeNested(nested)
    for (const r of nested.reads) nestedReads.add(r)
  }

  const readers = new Set(segmentList.map((s) => s.reads).filter((r) => r !== undefined))
  for (const { body, at } of heredocs) {
    if (!mentionsGuarded(body, binaries) || heredocIsText(at, segmentList, tokens, nestedReads.size > 0 ? [...substitutions, ...processSubstitutions] : [])) continue
    for (const r of nestedReads) readers.add(r)
    // Code in another heredoc may run the file that this one wrote.
    const launched = readers.has('code') && heredocs.some((h) => h.body !== body && startsProcess(h.body, true))
    const unknown = readers.has('unknown') || launched
    if (readers.has('code') && startsProcess(body, segmentList.some((s) => BACKTICK_RUNS.test(s.head))) && mayRunGuarded(body, binaries)) ambiguous = true
    if (unknown && mayRunGuarded(body, binaries)) ambiguous = true
    if (unknown || readers.has('shell')) takeNested(parseAt(body, binaries, depth + 1, mentionsBinary), unknown)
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
  for (const { reads } of segmentList) if (reads !== undefined) nestedReads.add(reads)
  return { invocations, ambiguous, unresolvedMention, reads: nestedReads }
}
