// Resolves the kubeconfig context a command will actually hit.
//
// Synchronous by necessity: ctx.tools.guard() is a synchronous seam, so the
// deny path cannot await. Reads are cached on (path, mtime, size).

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

const cache = new Map()
// Keys carry mtime+size, so every kubeconfig rewrite adds an entry. Bound it;
// a full clear is fine since the next read just repopulates.
const CACHE_MAX = 64

/** KUBECONFIG may list several files; the first one owns current-context. */
function primaryPath(explicit, env) {
  if (explicit) return explicit
  const fromEnv = env.KUBECONFIG
  if (fromEnv) {
    const first = fromEnv.split(delimiter).filter(Boolean)[0]
    if (first) return first
  }
  return join(homedir(), '.kube', 'config')
}

/**
 * Read `current-context` from a kubeconfig.
 * @returns {string|null} null when it cannot be determined, which callers must
 *   treat as non-local rather than as absence of risk.
 */
function currentContext(path) {
  let key
  try {
    const st = statSync(path)
    key = `${path}:${st.mtimeMs}:${st.size}`
    if (cache.has(key)) return cache.get(key)
  } catch {
    return null
  }
  let value = null
  try {
    const text = readFileSync(path, 'utf8')
    const m = text.match(/^current-context:[ \t]*(?:"([^"]*)"|'([^']*)'|(\S+))[ \t]*$/m)
    const found = m?.[1] ?? m?.[2] ?? m?.[3]
    if (found) value = found
  } catch {
    value = null
  }
  if (cache.size >= CACHE_MAX) cache.clear()
  cache.set(key, value)
  return value
}

/**
 * @param {object} inv parsed invocation
 * @param {NodeJS.ProcessEnv} env
 * @returns {{context: string|null, source: 'flag'|'kubeconfig'}}
 */
export function resolveContext(inv, env = process.env) {
  // --server/--token point the request at a cluster the kubeconfig knows
  // nothing about, so a kubeconfig-derived context cannot vouch for it.
  if (inv.serverOverride) return { context: null, source: 'flag' }
  if (inv.context && !inv.remote) return { context: inv.context, source: 'flag' }
  if (inv.remote || (inv.contextUnknown && !inv.kubeconfig)) return { context: null, source: 'kubeconfig' }
  // An inline assignment on the same command line wins over the ambient value.
  const effective = { ...env, ...(inv.env ?? {}) }
  const path = primaryPath(inv.kubeconfig, effective)
  return {
    // The command may run in another directory than dsh, so a relative path
    // could name a different file here.
    context: isAbsolute(path) ? currentContext(path) : null,
    source: 'kubeconfig',
  }
}

export const _clearCache = () => cache.clear()
