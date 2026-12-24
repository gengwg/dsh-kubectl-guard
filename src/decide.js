// The whole policy, as one pure-ish function. Kept separate from the cordis
// wiring so it can be tested as a table of strings in, decisions out.

import { parseCommand } from './matcher.js'
import { resolveContext } from './resolver.js'
import { classify } from './classifier.js'
import { tierOf, revealsSecrets, IRREVERSIBLE } from './verbs.js'
import { label } from './redact.js'

const RANK = { allow: 0, ask: 1, deny: 2 }

/** Matcher normalizes known dry-run modes to true; everything else is false. */
const isDryRun = (inv) => inv.dryRun === true

export function decide(command, cfg, env = process.env, remote = false) {
  const binaries = new Set(cfg.binaries)
  const { invocations, ambiguous } = parseCommand(command, binaries)

  let worst = { action: 'allow' }
  const take = (next) => { if (RANK[next.action] > RANK[worst.action]) worst = next }

  if (ambiguous) {
    const hitsIrreversible = [...IRREVERSIBLE].some((v) =>
      new RegExp(`(^|[^A-Za-z0-9_-])${v}([^A-Za-z0-9_-]|$)`).test(command)) ||
      // On the command line of a guarded binary, not of a `git fetch --prune` beside it.
      command.replace(/\\\r?\n/g, ' ').replace(/"[^"]*"|'[^']*'/g, (quoted) => quoted.replace(/[\n;&|]/g, ' ')).split(/[\n;&|]/).some((part) => [...binaries].some((b) => part.includes(b)) &&
        /--replicas[=\s]\s*["']?0(?!\d)|--prune(?![\w-]|=(?:false|0|f)\b)/i.test(part))
    take(hitsIrreversible
      ? { action: 'deny', reason: 'kubectl-guard: command could not be parsed with confidence and contains an irreversible verb; refusing rather than guessing. Run it yourself if you intend it.' }
      : { action: 'ask', reason: 'kubectl-guard: command could not be parsed with confidence and may mutate a cluster.' })
  }

  for (const inv of invocations) {
    const { context } = resolveContext(remote ? { ...inv, remote } : inv, env)
    const tier = isDryRun(inv) ? 'read' : tierOf(inv)

    if (tier === 'read') {
      if (!revealsSecrets(inv)) continue
      // `config view --raw` prints credentials for every context in the
      // kubeconfig, so the ambient context being local exempts nothing.
      if (inv.verb === 'config') {
        take({ action: 'ask', context, reason: "kubectl-guard: 'config view --raw' prints kubeconfig credentials, and command output is sent to the model provider." })
        continue
      }
      if (classify(context, cfg.localContexts) === 'local') continue
      const where = label(context, cfg.showContextNames)
      take({ action: 'ask', context, reason: `kubectl-guard: this 'get' prints secret values from ${where}, which is not a local cluster, and command output is sent to the model provider.` })
      continue
    }
    // config mutations rewrite the kubeconfig itself, retargeting later
    // commands in the session, so the local-context exemption cannot cover
    // them: they ask regardless of where the ambient context points.
    if (inv.verb === 'config') {
      const what = inv.sub ? `config ${inv.sub}` : 'config'
      take({ action: 'ask', context, reason: `kubectl-guard: '${what}' rewrites the kubeconfig, which retargets later commands. Review the full command line before approving.` })
      continue
    }
    if (classify(context, cfg.localContexts) === 'local') continue

    const where = label(context, cfg.showContextNames)
    if (tier === 'irreversible') {
      take({ action: 'deny', context, reason: `kubectl-guard: '${inv.verb}' is irreversible and ${where} is not a local cluster. Denied.` })
    } else {
      // 'reversible' and 'unknown' both ask: an unrecognized verb is not
      // evidence that it is safe.
      take({ action: 'ask', context, reason: `kubectl-guard: '${inv.verb}' writes to ${where}, which is not a local cluster.` })
    }
  }
  // `guarded` says a guarded binary was involved, so the caller can tell a kubectl
  // allow from an unrelated shell command; `verbs` is safe to log, unlike the command.
  return { ...worst, guarded: invocations.length > 0 || ambiguous, verbs: invocations.map((inv) => inv.verb) }
}
