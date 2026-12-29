# dsh-kubectl-guard

[![Awesome](https://awesome.re/badge.svg)](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/gengwg/dsh-kubectl-guard)
[![npm](https://img.shields.io/npm/v/dsh-kubectl-guard.svg)](https://www.npmjs.com/package/dsh-kubectl-guard)

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) policy plugin that gates `kubectl` by kubeconfig context.

Irreversible verbs against a non-local cluster are denied outright. Recoverable writes ask first. Reads that would print secret values or raw kubeconfig credentials ask too, because command output is sent to the model provider. Other reads and local clusters are untouched.

It registers no tools of its own — it inspects the `command` argument of shell tool calls, so it covers what the agent writes on a shell command line (see [Limitations](#limitations)).

## Install

Requires [pnpm](https://pnpm.io), which `dsh plugin` shells out to.

**From npm:**

```
dsh plugin --profile web add dsh-kubectl-guard
```

**From source**, if you want to hack on it:

```
git clone https://github.com/gengwg/dsh-kubectl-guard
cd dsh-kubectl-guard
dsh plugin --profile web add "$PWD"
```

Either way, activation is automatic: the package declares `dsh.bundle`, so
`dsh plugin add` joins it to the profile's bundle stack. Restart dsh to load it.

Upgrading from 0.1.x, which installed as a plain dependency: delete the manual
insert entry from `~/.dsh/profiles/<profile>/cordis.patch.yml`. Bundle and user
patch layers both apply, so leaving it in loads the guard twice.

## Examples

Nothing to invoke. Ask the agent to do its normal work; the guard sits in the
tool pipeline and inspects the shell command before it runs.

Blocked, with the cluster name replaced by a per-session pseudonym:

```
> delete the stuck nginx pod

Error: kubectl-guard: 'delete' is irreversible and ctx#4be1f92a is not a local
cluster. Denied.
```

Asked, so you approve it in the UI before it runs:

```
> roll out the new deployment

kubectl-guard: 'apply' writes to ctx#4be1f92a, which is not a local cluster.
[approve] [deny]
```

Untouched, because plain reads are not gated (`get secret` with `-o yaml` asks, since it prints the values):

```
> what pods are failing in kube-system?

kubectl get pods -n kube-system --field-selector=status.phase!=Running
NAME         READY   STATUS             RESTARTS
api-7d9f8c   0/1     CrashLoopBackOff   14
```

Untouched, because the context is local:

```
> wipe the test namespace on my kind cluster

kubectl --context kind-dev delete ns test
namespace "test" deleted
```

Dry runs are reads, so they pass and give the agent a way to show you a change
before asking for it:

```
kubectl apply --dry-run=server -f deploy.yaml     # allowed
kubectl apply -f deploy.yaml                      # asks
```

Turn the guard off for one session without editing config:

```
dsh web --patch <(echo '- id: kubectl-guard
  disabled: true')
```

## Behavior

| Command | Non-local context | Local context |
|---|---|---|
| `get`, `describe`, `logs`, `top` | allow | allow |
| `get secret` with `-o yaml`, `json`, `jsonpath` or a template; `get --raw` on a secrets path | ask | allow |
| `config view --raw` | ask | ask |
| `auth can-i` | allow | allow |
| `auth reconcile` | ask | allow |
| `config use-context`, other mutating `config` subcommands | ask | ask |
| `apply`, `patch`, `scale`, `exec` | ask | allow |
| `delete`, `drain`, `evict` | deny | allow |
| `scale --replicas=0` | deny | allow |
| `apply --prune` | deny | allow |
| `replace --force` | deny | allow |
| `apply --dry-run=server` | allow | allow |

A context is local only if it matches `localContexts`. Everything else, including a kubeconfig that cannot be read, is treated as production.

The context is resolved the way the shell would resolve it: an explicit
`--context` wins, then `--kubeconfig`, then a `KUBECONFIG=` assignment written
inline on the same command line, then the ambient environment. That last case
matters -- without it, `KUBECONFIG=/path/to/prod kubectl delete ...` would be
judged against whatever your shell happened to point at.

## Config

```yaml
config:
  localContexts: [minikube, 'kind-*', docker-desktop]
  binaries: [kubectl, k]
  guardedTools: [bash, pwsh]
  showContextNames: false
  haltAfterDenials: 3
  decisionLog: ''
```

`showContextNames` is off by default: blocked-command messages go to the model, and therefore to the LLM provider. With it off the model sees a stable per-session pseudonym like `ctx#4be1f92a` instead of your cluster's name.

`haltAfterDenials`: after this many kubectl denials in a row, the guard refuses every kubectl command for the rest of that chat, reads included, and tells the agent to stop and ask you. An agent that keeps trying variants after a refusal is routing around the guard. Subagents count toward the chat that started them and are halted with it, so delegating doesn't start a fresh count. A fork you make yourself is a separate chat. An allowed or approved kubectl command resets the count; other shell commands don't affect it. Set `0` to turn the halt off. Start a new chat to clear a halt.

`decisionLog`: a file path to append one JSON line per kubectl decision (`at`, `action`, `verbs`, `reason`). It records the verbs and the model-facing reason, which uses the pseudonym, never the command line, since a command can carry tokens. Empty, the default, writes nothing.

## Failing closed

A gate that can be talked around is worse than none. Active `sh -c`, `eval`, `xargs`, backticks or complex command substitutions, and an unterminated quote, are treated as a mutation when a guarded binary is mentioned: denied if the text contains an irreversible verb, asked otherwise. A guarded word inside quoted data — a grep pattern, or a single-quoted inline script — is not executed and does not by itself make the command ambiguous. An unknown verb asks rather than allows.

Comments, heredoc bodies, line continuations, subshells, functions, `case` arms and process substitutions are parsed as the shell would read them. A command the guard does not know (`ssh`, `find -exec`, `flock`, `python3 -c`, ...) is treated the same way as those above when its arguments look like they run a guarded binary with anything but a plain read.

A heredoc is ignored only when it is plainly text: printed, passed to `git commit`, or written to a document such as `notes.md` that nothing else on the line runs. Written anywhere else, it counts if any shell or unknown command is on the same line. A script written by one tool call and run by the next is not seen.

The current context stops counting as local when the same line may change it first: `export KUBECONFIG=`, `kubectx`, `aws eks update-kubeconfig`, `source`, `sudo` or a relative kubeconfig path. So does `--cluster` or `--server`, and any call sent to a remote dsh host. An explicit `--context` still decides, except on a remote host.

Parameter expansions are read per word. A quoted expansion such as `"$ctx"` in `kubectl --context "$ctx" get pods` is one argv word and leaves the verb and flags readable, so the command is judged normally (and a variable context is not statically known, so it counts as production). An unquoted expansion can split into several words, and an expansion in the command name, verb or flag name can change what runs, so those commands stay ambiguous. The exception is an expansion attached to a literal flag (`--context=$C`, `-n$NS`) when the variable was assigned a literal single word earlier in the same command, or bound by a literal `for VAR in a b` list: `C=ctx; kubectl --context=$C get ns` and `for C in a b; do kubectl --context=$C get ns; done` treat the expansion as one argv word. A standalone expansion such as `kubectl get pods $NS` stays ambiguous. The value stays dynamic, so the context still counts as production. In assignment position (`tree=$(git rev-parse HEAD)`) an unquoted command substitution is not word-split and is parsed like a quoted substitution; the same form as an argument stays opaque. An attached `--dry-run=...` value that is dynamic or not a known dry-run mode is not treated as a dry run.

A double-quoted `$(...)` substitution holding a simple, single-line command is parsed recursively, so `echo "$(kubectl config current-context)"` and other read-only substitutions are judged by their inner command; an inner delete or write keeps its verdict. A simple unquoted `$(...)` in assignment position is parsed the same way. Other unquoted or nested substitutions, comments, `case`, subshells, arithmetic and active backticks stay opaque.

A quoted array reference (`"${FLAGS[@]}"`) is expanded when the array was assigned as a literal standalone assignment earlier in the same straight-line command, and the resulting invocation is still judged by its verb and flags. Unquoted array references, and arrays whose elements contain unquoted expansions, stay ambiguous. Control flow, a pipeline or background operator on the assignment, shell functions and commands that can mutate shell state (`unset`, `read`, `set`, `eval`, `source`, and the like) disable that expansion, leaving the reference ambiguous. `command -v <binary>` and `command -V <binary>` only print a command path, so they are not treated as executing the guarded binary.

## What this is not

This gates a cooperative agent, not an adversary. It reads the command string
the agent asked to run, so anything that hides the binary name from that string
defeats it by construction -- `$KUBECTL delete ...` with the name only in the
environment, a shell alias resolved at runtime, a base64 round-trip.

Indirection that still contains the literal name is caught: `K=kubectl; $K
delete pod foo` is denied, because an unquoted `$` expansion (or an opaque
substitution) alongside a mention of a guarded binary makes the command
opaque, and opaque plus an irreversible verb is a denial. But treat the guard
as a seatbelt against a confused agent, not a sandbox against a hostile one.
If you need the stronger property, take the credential away rather than
filtering the command.

## Limitations

- It reads the command line, not what the command goes on to do. A script file, an alias or function defined earlier, a file copied over the kubeconfig, or text typed into an open terminal (`terminal_send`) is not seen. Use credentials that cannot delete for anything that must be impossible.
- Only the tools in `guardedTools` are checked, by exact name; add remote shell tools such as `<host>_bash` yourself.
- Only `kubectl`. helm, argocd and flux are not covered; the verb table is data, so adding them is an edit to `src/verbs.js`.
- Pass-through wrappers (`sudo`, `time`, `nice`, `timeout`, ...) are seen through, including their value-taking options and `timeout`'s duration. A wrapper that takes a bare positional argument before the command, such as `chrt -f 10 kubectl ...` or `taskset 0x1 kubectl ...`, misaligns the scan; when a guarded binary follows in that segment it is treated as ambiguous (asks or denies) rather than skipped.
- Secret reads are recognized by the resource names on the command line. `get -f manifests/ -o yaml` prints any Secret the manifests name without asking, and so does `exec` into a pod that mounts one (though `exec` asks as a write).
- `current-context` is read with a line-anchored regex, not a YAML parser. Unreadable or unmatched means production, so the failure direction is safe.
- The pseudonym salt is per-process: ids are stable within a session, not across restarts.
- Guards are synchronous, so the deny path does no I/O beyond a cached `readFileSync`.

## Test

```
npm test
```

MIT.
