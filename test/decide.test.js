import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decide } from '../src/decide.js'
import { _clearCache } from '../src/resolver.js'

// Synthetic names only. Nothing here names a real cluster.
const PROD_CONTEXT = 'orbital-badger-prod'

const dir = mkdtempSync(join(tmpdir(), 'kguard-'))
const kubeconfig = join(dir, 'config')
writeFileSync(kubeconfig, `apiVersion: v1\nkind: Config\ncurrent-context: ${PROD_CONTEXT}\n`)
const env = { KUBECONFIG: kubeconfig }

const cfg = {
  localContexts: ['minikube', 'kind-*'],
  binaries: ['kubectl', 'k'],
  guardedTools: ['bash'],
  showContextNames: false,
}

const cases = [
  ['read is allowed',                 'kubectl get pods',                          'allow'],
  ['irreversible is denied',          'kubectl delete pod web-1',                  'deny'],
  ['drain is denied',                 'kubectl drain node-3',                      'deny'],
  ['write asks',                      'kubectl apply -f deploy.yaml',              'ask'],
  ['patch asks',                      'kubectl patch deploy web -p "{}"',          'ask'],
  ['scale to zero is denied',         'kubectl scale --replicas=0 deploy/web',     'deny'],
  ['scale up only asks',              'kubectl scale --replicas=3 deploy/web',     'ask'],
  ['dry run is a read',               'kubectl apply --dry-run=server -f d.yaml',  'allow'],
  ['local context is exempt',         'kubectl --context minikube delete ns foo',  'allow'],
  ['kind glob is exempt',             'kubectl --context kind-dev delete pod x',   'allow'],
  ['non-kubectl is untouched',        'ls -la && echo done',                       'allow'],
  ['piped write still asks',          'cat d.yaml | kubectl apply -f -',           'ask'],
  ['alias is covered',                'k delete pod x',                            'deny'],
  ['opaque wrapper + delete denies',  'bash -c "kubectl delete ns foo"',           'deny'],
  ['command substitution asks',       'kubectl apply -f $(mktemp)',                'ask'],
  ['unknown verb asks',               'kubectl frobnicate widget',                 'ask'],
  ['chained: worst wins',             'kubectl get po && kubectl delete po x',     'deny'],
  ['apply --prune deletes, so deny',  'kubectl apply --prune -f d.yaml',           'deny'],
  ['replace --force deletes, so deny','kubectl replace --force -f d.yaml',         'deny'],
  ['plain replace only asks',         'kubectl replace -f d.yaml',                 'ask'],
  ['auth can-i reads',                'kubectl auth can-i get pods',                'allow'],
  ['auth reconcile writes RBAC',      'kubectl auth reconcile -f rbac.yaml',        'ask'],
  // Variable indirection: the binary never appears as a bare token, so the
  // parser must fall back to treating the whole command as opaque.
  ['aliased binary via $VAR',         'K=kubectl; $K delete pod foo',               'deny'],
  ['whole command in a variable',     'CMD="kubectl delete"; $CMD pod foo',         'deny'],
  ['braced expansion is opaque too',  'kubectl ${VERB} pod foo',                    'ask'],
  // pflag applies the LAST occurrence of a repeated flag; the parser must too.
  ['last --dry-run wins',             'kubectl apply -f d.yaml --dry-run=client --dry-run=none', 'ask'],
  ['last --context wins',             'kubectl delete pod x --context minikube --context prod-eu', 'deny'],
  ['last --replicas wins',            'kubectl scale deploy/web --replicas=3 --replicas=0', 'deny'],
  // pflag stops at `--`: later tokens are the remote command, not kubectl flags.
  ['flags after -- are not kubectl flags', 'kubectl exec prod-pod -- ./runbook.sh --dry-run', 'ask'],
  ['context after -- does not exempt', 'kubectl exec prod-pod -- ./migrate.sh --context minikube', 'ask'],
  // Quoted expansions are single argv words, so the verb and flags remain
  // readable. Unquoted expansions can split into extra words and stay opaque.
  ['quoted context read is allowed',  'kubectl get pods --context "$CTX"',      'allow'],
  ['quoted namespace read is allowed', 'kubectl get pods -n "$NS" -o yaml',     'allow'],
  ['attached quoted namespace reads',  'kubectl -n"$NS" get pods',              'allow'],
  ['quoted context write asks',       'kubectl --context "$CTX" apply -f d.yaml', 'ask'],
  ['quoted context delete denies',    'kubectl --context "$CTX" delete pod x',  'deny'],
  ['quoted resource with yaml asks',  'kubectl get "$RES" -o yaml',             'ask'],
  ['quoted manifest dump asks',       'kubectl get -f "$FILE" -o yaml',         'ask'],
  ['attached -f manifest dump asks',  'kubectl get -f"$FILE" -o yaml',         'ask'],
  ['quoted output format asks',       'kubectl get secret db -o "$FMT"',        'ask'],
  ['quoted raw path asks',            'kubectl get --raw "$PATH"',              'ask'],
  ['last static --raw wins',          'kubectl get --raw "$PATH" --raw /healthz', 'allow'],
  ['last dynamic --raw asks',         'kubectl get --raw /healthz --raw "$PATH"', 'ask'],
  ['dynamic --dry-run is not a dry run', 'kubectl apply -f d.yaml --dry-run="$D"', 'ask'],
  ['unknown --dry-run value is not a dry run', 'kubectl apply -f d.yaml --dry-run=bogus', 'ask'],
  ['bare --dry-run is a dry run',     'kubectl apply --dry-run -f d.yaml',      'allow'],
  ['last --dry-run=none wins over bare', 'kubectl apply --dry-run --dry-run=none -f d.yaml', 'ask'],
  ['last bare --dry-run wins over none', 'kubectl apply -f d.yaml --dry-run=none --dry-run', 'allow'],
  ['--dry-run=true is a dry run',     'kubectl apply -f d.yaml --dry-run=true', 'allow'],
  ['--dry-run=false is not a dry run','kubectl apply -f d.yaml --dry-run=false','ask'],
  ['--dry-run=0 is not a dry run',    'kubectl apply -f d.yaml --dry-run=0',    'ask'],
  ['--dry-run=unchanged is a dry run','kubectl apply -f d.yaml --dry-run=unchanged', 'allow'],
  ['bare --dry-run keeps its operand positional', 'kubectl apply -f d.yaml --dry-run "$MODE"', 'allow'],
  ['dynamic auth subcommand asks',    'kubectl auth "$SUB"',                    'ask'],
  ['dynamic replicas asks',           'kubectl scale deploy/web --replicas="$R"', 'ask'],
  ['unquoted expansion stays opaque', 'kubectl get pods -n $NS',                'ask'],
  ['unquoted resource variable asks', 'kubectl get $NS',                        'ask'],
  // A quoted `$(...)` substitution runs a nested command; judge that command
  // by its own verdict and leave complex forms opaque.
  ['quoted substitution read is allowed', 'echo "context: $(kubectl config current-context)"', 'allow'],
  ['quoted substitution with flags reads', `echo "ctx: $(kubectl --context=demo@cluster config current-context 2>&1)"; echo "$(kubectl config view --minify --context=demo@cluster -o jsonpath='{.contexts[0].name}' 2>&1)"`, 'allow'],
  ['quoted substitution delete denies', 'echo "$(kubectl delete pod x)"',        'deny'],
  ['quoted substitution write asks',    'echo "$(kubectl apply -f d.yaml)"',    'ask'],
  ['quoted substitution secret read asks', 'echo "$(kubectl get secret db -o yaml)"', 'ask'],
  ['quoted substitution config view --raw asks', 'echo "$(kubectl config view --raw)"', 'ask'],
  ['quoted substitution assignment delete denies', 'X="$(kubectl delete pod x)"; echo "$X"', 'deny'],
  ['assignment substitution parses read', 'tree=$(git rev-parse HEAD); echo "$tree"', 'allow'],
  ['assignment substitution parses safe guarded read', 'x=$(kubectl get pods)', 'allow'],
  ['assignment substitution secret read asks', 'x=$(kubectl get secret db -o yaml)', 'ask'],
  ['assignment substitution delete denies', 'x=$(kubectl delete pod x)', 'deny'],
  ['leading redirection before assignment substitution', '2>&1 FOO=$(git rev-parse HEAD) kubectl get pods', 'allow'],
  // A literal array assigned in straight-line code can be expanded for the
  // guarded command without guessing; it is still parsed through the gate.
  ['array flags allow read', 'K="$HOME/.kube/configs/demo.yaml"; C=(--kubeconfig="$K" --context=admin@prod); kubectl "${C[@]}" get clusterpolicy -o name 2>&1 | head -20', 'allow'],
  ['array flags still deny delete', 'C=(--context admin@prod); kubectl "${C[@]}" delete pod x', 'deny'],
  ['array flags still ask exec', 'C=(--context admin@prod); kubectl "${C[@]}" -n rook-ceph exec deploy/rook-ceph-tools -- ceph fs subvolume ls', 'ask'],
  ['array flags local context delete allowed', 'C=(--context minikube); kubectl "${C[@]}" delete pod x', 'allow'],
  ['array with spaced parens allow read', 'C=( --context minikube ); kubectl "${C[@]}" get pods', 'allow'],
  ['array element unquoted expansion asks', 'C=($X); kubectl "${C[@]}" get pods', 'ask'],
  ['unquoted substitution in array stays fail-closed', 'C=($(echo get)); kubectl "${C[@]}" get pods', 'ask'],
  ['array in conditional not trusted', 'if true; then C=(get); fi; kubectl "${C[@]}" delete pod x', 'deny'],
  ['array after unset not trusted', 'C=(delete); unset C; kubectl "${C[@]}" pod x', 'deny'],
  ['array after function not trusted', 'f() { C=(delete); }; C=(get); f; kubectl "${C[@]}" pod x', 'deny'],
  ['array assigned in pipeline not trusted', 'C=(get) | cat; kubectl "${C[@]}" delete pod x', 'deny'],
  ['array element reassignment not trusted', 'C=(get); C[0]=delete; kubectl "${C[@]}" pod x', 'deny'],
  ['array scalar reassignment not trusted', 'C=(get); C=delete; kubectl "${C[@]}" pod x', 'deny'],
  ['array append not trusted', 'C=(get); C+=(delete); kubectl "${C[@]}" pod x', 'deny'],
  ['unknown array reference in guarded segment asks', 'kubectl get pods "${C[@]}"', 'ask'],
  ['control-flow array cannot hide context flag', 'if true; then C=(--context admin@prod); fi; kubectl --context minikube delete pod x "${C[@]}"', 'deny'],
  // A scalar assigned or looped over as a literal safe word can be expanded
  // unquoted without letting it split into extra argv words. The value stays
  // dynamic, so it still counts as a non-local context.
  ['scalar context read allows', 'C=ctx-alpha-prod; kubectl --context=$C get ns', 'allow'],
  ['scalar context delete still denies', 'C=ctx-alpha-prod; kubectl --context=$C delete pod x', 'deny'],
  ['scalar context apply still asks', 'C=ctx-alpha-prod; kubectl --context=$C apply -f d.yaml', 'ask'],
  ['loop over literal contexts reads', 'for C in ctx-alpha-prod ctx-beta-prod; do kubectl --context=$C get ns; done', 'allow'],
  ['loop over literal contexts deletes', 'for C in ctx-alpha-prod ctx-beta-prod; do kubectl --context=$C delete pod x; done', 'deny'],
  ['unsafe scalar assignment stays opaque', 'C="foo bar"; kubectl --context=$C get ns', 'ask'],
  ['scalar reassignment with unsafe value stays opaque', 'C=safe; C="foo bar"; kubectl --context=$C get ns', 'ask'],
  ['scalar after unset stays opaque', 'C=safe; unset C; kubectl --context=$C get ns', 'ask'],
  ['scalar assigned in pipeline not trusted', 'C=safe | cat; kubectl --context=$C get ns', 'ask'],
  ['scalar as bare positional stays opaque', 'C=--output=yaml; kubectl get secret db $C', 'ask'],
  ['loop var as bare positional stays opaque', 'for C in --output=yaml; do kubectl get secret db $C; done', 'ask'],
  ['substitution in verb stays ambiguous', 'kubectl $(echo delete) pod x',      'deny'],
  ['unquoted substitution stays opaque', 'echo $(kubectl get pods)',            'ask'],
  ['unquoted expansion inside substitution stays opaque', 'echo "$(kubectl get pods -n $NS)"', 'ask'],
  ['quoted expansion inside substitution reads', 'echo "$(kubectl --context "$CTX" get pods)"', 'allow'],
  ['nested substitution stays opaque', 'echo "$(echo "$(kubectl delete pod x)")"', 'deny'],
  ['case inside substitution stays opaque', 'echo "$(case x in x) echo; esac; kubectl delete pod x)"', 'deny'],
  ['comment inside substitution stays opaque', 'echo "$(# )\nkubectl delete pod x\n)"', 'deny'],
  ['dynamic substitution context delete denies', 'kubectl delete pod x --context="$(echo minikube)"', 'deny'],
  ['single-quoted substitution is literal', "echo '$(kubectl delete pod x)'",   'allow'],
  ['unrelated substitution alongside read', 'echo "$(date)"; kubectl get pods', 'allow'],
  ['leading redirection still finds delete', '> /tmp/out kubectl delete pod x', 'deny'],
  ['leading fd redirection still finds delete', '2>&1 kubectl delete pod x',    'deny'],
  ['leading redirection before read', '2>/dev/null kubectl get pods',           'allow'],
  ['leading redirection inside substitution denies', 'echo "$(>/tmp/out kubectl delete pod x)"', 'deny'],
  ['quoted > before & stays a background separator', 'grep ">"& kubectl delete pod x', 'deny'],
  ['coproc delete denies', 'coproc kubectl delete pod x',                       'deny'],
  ['line-continued substitution stays opaque', 'echo "$(kubectl \\\ndelete pod x)"', 'deny'],
  ['quoted KUBECONFIG delete denies', 'KUBECONFIG="$KC" kubectl delete pod x',  'deny'],
  ['loop over quoted contexts reads', 'for ctx in alpha-prod beta-prod; do kubectl --context "$ctx" get pods; done', 'allow'],
  ['loop over quoted contexts deletes','for ctx in alpha-prod beta-prod; do kubectl --context "$ctx" delete pod x; done', 'deny'],
  // `use-context` retargets the session, so it asks even against a local
  // ambient context — and a chained delete then asks as well.
  ['use-context asks',                'kubectl config use-context prod-eu',         'ask'],
  ['config view still reads',         'kubectl config view',                        'allow'],
  // `use-context` retargets the session, so it asks even against a local
  // ambient context — see the dedicated chain test below, which needs a local
  // kubeconfig to prove the delete no longer slips through pre-switch.
  // --server/--token bypass the kubeconfig, so its context vouches for nothing.
  ['--server cannot hide behind local kubeconfig', 'kubectl --server https://10.0.0.5:6443 --token t delete pod x', 'deny'],
  // A binary mentioned in a non-head position mutates nothing.
  ['mention in grep is not gated',    'grep -rn "kubectl delete" runbooks/',  'allow'],
  ['mention in echo is not gated',    'echo "run kubectl delete carefully"',  'allow'],
  ['mention in echo with variable is not gated', 'echo "kubectl delete $X"',  'allow'],
  // Quoted data stays inert even when another word on the line uses an
  // unquoted form, or when a single-quoted script contains backticks.
  ['quoted grep mention with git substitution', "grep -c 'kubectl config current-context' README.md; tree=$(git rev-parse HEAD^{tree}); echo \"$tree\"", 'allow'],
  ['single-quoted node script with backticks', "node -e 'const c = `grep -c \"kubectl config current-context\" f; x=$(git rev-parse HEAD)`; console.log(c)'", 'allow'],
  // Active forms remain guarded.
  ['active backtick read asks',        "echo `kubectl get pods`",             'ask'],
  ['active backtick delete denies',    "echo `kubectl delete pod x`",         'deny'],
  ['backtick in single quotes is inert', "echo '`kubectl delete pod x`'",     'allow'],
  ['eval with static guarded command denies', "eval 'kubectl delete pod x'",  'deny'],
  ['eval with variable command denies', 'CMD=kubectl; eval "$CMD delete pod x"', 'deny'],
  ['xargs with guarded command denies', 'echo pod-x | xargs kubectl delete pod', 'deny'],
  ['eval after and-chain denies',      "true && eval 'kubectl delete pod x'", 'deny'],
  ['xargs after semicolon denies',     'true; xargs kubectl delete pod',      'deny'],
  ['sh -c guarded read asks',          "sh -c 'kubectl get pods'",            'ask'],
  ['eval in substitution asks',        "echo \"$(eval 'kubectl get pods')\"", 'ask'],
  ['sh -c in substitution asks',       "echo \"$(sh -c 'kubectl get pods')\"", 'ask'],
  ['xargs in substitution denies',     'echo "$(xargs kubectl delete pod)"',  'deny'],
  ['assignment prefix before substitution denies', 'FOO=1 $(echo kubectl delete pod x)', 'deny'],
  ['assignment prefix before guarded read asks', 'FOO=1 $(echo kubectl get pods)', 'ask'],
  ['eval and xargs words in grep are inert', "grep -n -e 'eval xargs' -e 'kubectl delete' README.md", 'allow'],
  ['shell -c date with mention elsewhere', "grep -n 'kubectl' README.md; bash -c date", 'allow'],
  ['command -v query does not execute', 'type -a kubectl; command -v kubectl; ls -la "$(command -v kubectl)"', 'allow'],
  ['command -v query with another mention stays cautious', 'echo "$(command -v kubectl; echo kubectl)"', 'ask'],
  ['command wrapper still executes', 'command kubectl delete pod x', 'deny'],
  // Pass-through wrappers are seen through.
  ['sudo delete denies',              'sudo kubectl delete pod x',            'deny'],
  ['sudo -u form denies',             'sudo -u root kubectl delete pod x',    'deny'],
  ['sudo -u quoted user denies',      'sudo -u"$USER" kubectl delete pod x',  'deny'],
  ['sudo -n delete denies',           'sudo -n kubectl delete pod x',         'deny'],
  ['time apply asks',                 'time kubectl apply -f d.yaml',         'ask'],
  ['timeout read is allowed',         'for ctx in alpha-prod beta-prod; do timeout 25 kubectl --context "$ctx" -n argocd get applications -o name 2>&1 | head -20; done', 'allow'],
  ['timeout write asks',              'timeout 25 kubectl apply -f d.yaml',   'ask'],
  ['timeout delete denies',           'timeout 25 kubectl delete pod x',      'deny'],
  ['then delete denies',              'if true; then kubectl delete pod x; fi', 'deny'],
  ['env wrapper delete denies',       'env FOO=bar kubectl delete pod x',     'deny'],
  ['env -S command string is opaque', "env -S 'kubectl delete pod x'",       'deny'],
  ['unknown wrapper option value denies', 'sudo -X val kubectl delete pod x', 'deny'],
  ['unknown wrapper option read asks', 'sudo -X val kubectl get pods',       'ask'],
  ['unknown wrapper option on non-kubectl stays allow', 'sudo -X val ls',    'allow'],
  // Command output goes to the model provider, so reads that print secret
  // values or raw kubeconfig credentials ask outside local contexts.
  ['secret values ask',               'kubectl get secret db -o yaml',        'ask'],
  ['secret json asks',                'kubectl get secrets -n app -o json',   'ask'],
  ['secret jsonpath asks',            "kubectl get secret db -o jsonpath='{.data.password}' | base64 -d", 'ask'],
  ['attached -oyaml asks',            'kubectl get secret db -oyaml',         'ask'],
  ['--output= asks',                  'kubectl get secret/db --output=json',  'ask'],
  ['-o after boolean shorthand asks', 'kubectl get secrets -Ao yaml',         'ask'],
  ['secret in a comma list asks',     'kubectl get cm,secret -o yaml',        'ask'],
  ['secret as a later resource asks', 'kubectl get cm/app secret/db -o yaml', 'ask'],
  ['last -o wins',                    'kubectl get secret db -o name -o yaml', 'ask'],
  ['--template asks',                 "kubectl get secret db --template='{{.data.token}}'", 'ask'],
  ['raw API path to secrets asks',    'kubectl get --raw /api/v1/namespaces/app/secrets/db', 'ask'],
  ['config view --raw asks',          'kubectl config view --raw',            'ask'],
  ['config view --raw asks on local', 'kubectl --context minikube config view --raw --minify', 'ask'],
  ['secret names only',               'kubectl get secrets',                  'allow'],
  ['describe secret shows sizes only','kubectl describe secret db',           'allow'],
  ['-o name prints names only',       'kubectl get secrets -o name',          'allow'],
  ['-o wide prints no values',        'kubectl get secret db -o wide',        'allow'],
  ['yaml of a configmap',             'kubectl get cm app -o yaml',           'allow'],
  ['namespace called secrets',        'kubectl get pods -n secrets -o yaml',  'allow'],
  ['raw API path elsewhere',          'kubectl get --raw /healthz',           'allow'],
  ['local secret values are exempt',  'kubectl --context kind-dev get secret db -o yaml', 'allow'],
]

for (const [title, command, expected] of cases) {
  test(title, () => {
    _clearCache()
    assert.equal(decide(command, cfg, env).action, expected, command)
  })
}

// Shell syntax that used to hide a command from the parser, and lookalikes
// that must stay readable. The command text is the title.
const localKubeconfig = join(dir, 'local-config')
writeFileSync(localKubeconfig, 'apiVersion: v1\nkind: Config\ncurrent-context: minikube\n')
const syntaxCases = [
  ["# Don't wait\nkubectl delete ns x\n# Check it's gone", 'deny'],
  ["cat > n.md <<'EOF'\nDon't scale this.\nEOF\nkubectl delete ns x\ncat > m.md <<'EOF'\nIt's done.\nEOF", 'deny'],
  ["kubectl get secret db -n app \\\n  -o yaml", 'ask'],
  ["kubectl scale deploy/web \\\n  --replicas=0", 'deny'],
  ["(kubectl delete ns x)", 'deny'],
  ["f() { kubectl delete pod x; }; f", 'deny'],
  ["case \"$e\" in\n  prod) kubectl delete ns x ;;\nesac", 'deny'],
  ["cat <(kubectl get secret db -o yaml)", 'ask'],
  ["< d.yaml kubectl delete -f -", 'deny'],
  ["ssh bastion 'kubectl delete ns x'", 'deny'],
  ["find . -name '*.yaml' -exec kubectl delete -f {} \\;", 'deny'],
  ["kubectl get pods | awk '{print \"kubectl delete pod \"$1}' | sh", 'deny'],
  ["bash <<< \"kubectl delete pod x\"", 'deny'],
  ["zsh -c 'kubectl delete pod x'", 'deny'],
  ["trap 'kubectl delete pod dbg' EXIT; echo hi", 'deny'],
  ["aws-vault exec prod -- kubectl delete pod x", 'deny'],
  ["kubectl.exe delete pod x", 'deny'],
  ["kubectl config view --flatten", 'ask'],
  ["kubectl label secret db a=b --dry-run=client -o yaml", 'ask'],
  ["kubectl --request-timeout 10s delete ns x", 'deny'],
  ["kubectl apply --prune=true -f d.yaml", 'deny'],
  ["kubectl replace --force=true -f d.yaml", 'deny'],
  ["cat > runbook.md <<'EOF'\nTo remove it run:\nkubectl delete pod x\nEOF", 'allow'],
  ["# what's failing?\nkubectl get pods", 'allow'],
  ["kubectl get pods \\\n  -n kube-system", 'allow'],
  ["(kubectl get pods)", 'allow'],
  ["git commit -m \"docs: explain kubectl delete\"", 'allow'],
  ["python3 -c 'for k in d: print(k); d.delete(k)'", 'allow'],
  ["python3 -c \"import subprocess; subprocess.run('kubectl delete ns x', shell=True)\"", 'deny'],
  ["node -e 'require(\"child_process\").execSync(\"kubectl delete ns x\")'", 'deny'],
  ["awk 'BEGIN { system(\"kubectl delete ns x\") }'", 'deny'],
  ["awk '/kubectl delete/ { print $1 }' notes.md", 'allow'],
  ["uv run kubectl delete ns x", 'deny'],
  ["ssh bastion k delete ns x", 'deny'],
  ["redis-cli set k v", 'allow'],
  ["python3 - <<'EOF'\nimport subprocess\nsubprocess.run([\"kubectl\", \"delete\", \"ns\", \"x\"])\nEOF", 'deny'],
  ["python3 - <<'EOF'\nprint('kubectl delete ns x')\nEOF", 'allow'],
  ["ssh bastion 'kubectl get pods'", 'allow'],
  ["ssh bastion 'kubectl get pods; kubectl delete ns x'", 'deny'],
  ["ssh bastion 'kubectl get secret db -o yaml'", 'ask'],
  ["ssh bastion k --context prod delete ns x", 'deny'],
  ["flock /tmp/l kubectl --context prod delete ns x", 'deny'],
  ["vim kubectl.md", 'allow'],
  // Heredocs into anything that is not known to treat them as data.
  ["docker exec -i c sh <<'EOF'\nkubectl delete ns x\nEOF", 'deny'],
  ["sudo -i <<'EOF'\nkubectl delete ns x\nEOF", 'deny'],
  ["su - <<'EOF'\nkubectl delete ns x\nEOF", 'deny'],
  ["flock /tmp/l bash <<'EOF'\nkubectl delete ns x\nEOF", 'deny'],
  ["kubectl exec -i pod -- sh <<'EOF'\nkubectl delete ns x\nEOF", 'deny'],
  ["uv run python - <<'EOF'\nimport os\nos.system(\"kubectl delete ns x\")\nEOF", 'deny'],
  ["kubectl apply -f - <<'EOF'\ndata:\n  help: run kubectl delete ns x\nEOF", 'ask'],
  ["cat > doc.md <<EOF\nRun \\`kubectl delete ns x\\`\nEOF", 'allow'],
  ["cat > doc.md <<EOF\n`kubectl delete ns x`\nEOF", 'deny'],
  // Flags after a process substitution belong to the outer command.
  ["kubectl apply -f <(kustomize build .) --prune", 'deny'],
  ["kubectl replace -f <(cat d.yaml) --force", 'deny'],
  ["diff <(kubectl get cm a -o yaml) <(kubectl get cm b -o yaml)", 'allow'],
  ["diff <(kubectl get cm a) <(kubectl delete cm b)", 'deny'],
  ["diff <(grep 'kubectl delete' a) b", 'allow'],
  ["bash <(echo 'kubectl delete ns x')", 'deny'],
  ["echo 'kubectl delete ns x' |& bash", 'deny'],
  ["v=${line%% #*}; kubectl delete ns x", 'deny'],
  ["echo $(timeout 30 k -n prod delete pod x)", 'deny'],
  ["bash <<'EOF'\ntimeout 30 k -n prod delete pod x\nEOF", 'deny'],
  ["K=k; $K delete ns x", 'deny'],
  ["(( 1 << x ))\nkubectl delete ns x\nx", 'deny'],
  ["perl -e 'print `kubectl delete ns x`'", 'deny'],
  ["docker run bitnami/kubectl:1.30 delete ns x", 'deny'],
  ["find . -exec grep -l 'kubectl delete' {} +", 'allow'],
  ["ssh host \"kubectl -n kube-system get events | grep -i evict\"", 'allow'],
  ["ssh host \"kubectl -n kube-system delete pod x\"", 'deny'],
  ["sqlite3 a.db 'select k, label from t'", 'allow'],
  // Arguments of otherwise harmless commands that do get run.
  ["git -c 'alias.z=!kubectl delete ns x' z", 'deny'],
  ["git -c core.pager='kubectl delete ns x' log", 'deny'],
  ["git submodule foreach 'kubectl delete ns x'", 'deny'],
  ["git rebase --exec 'kubectl delete ns x' main", 'deny'],
  ["git bisect run kubectl delete ns x", 'deny'],
  ["sed '1e kubectl delete ns x' f", 'deny'],
  ["git -c user.name=x commit -m 'kubectl delete is denied'", 'allow'],
  ["git log --grep 'kubectl delete' -- src/run", 'allow'],
  ["sed -n '/kubectl delete/p' f", 'allow'],
  ["sed 's/the kubectl delete/x/' f", 'allow'],
  ["cat <<E'OF'\nkubectl delete ns x\nEOF", 'allow'],
  ["cat <<E'OF'\nit's\nEOF\nkubectl delete ns x", 'deny'],
  ["kubectl --context minikube -shttps://10.0.0.5:6443 delete ns x", 'deny'],
  // A kubeconfig set elsewhere on the line may never reach kubectl.
  [`false && export KUBECONFIG=${localKubeconfig}; kubectl delete ns x`, 'deny'],
  [`KUBECONFIG=${localKubeconfig}; kubectl delete ns x`, 'deny'],
  [`(export KUBECONFIG=${localKubeconfig}; kubectl get pods); kubectl delete ns x`, 'deny'],
  [`if [ -f /nope ]; then export KUBECONFIG=${localKubeconfig}; fi; kubectl delete ns x`, 'deny'],
  ["pytest -k 'not kubectl'", 'allow'],
  ["while read k v; do echo \"$k $v\"; done < f", 'allow'],
  ["(( n = 1 << 2 ))\nkubectl delete ns x", 'deny'],
  ["(( n = (1 << 2) ))\nkubectl delete ns x\n2", 'deny'],
  ["echo $[1<<2]\nkubectl delete ns x\n2]", 'deny'],
  ["cat <<EOF\nnever closed\nkubectl delete ns x", 'deny'],
  ["kubectl scale deploy/web --replicas=0\ncat <<EOF\nnever closed", 'deny'],
  ["kubectl apply --prune -f d.yaml\ncat <<EOF\nnever closed", 'deny'],
  ["kubectl scale deploy/web --replicas=10\ncat <<EOF\nnever closed", 'ask'],
  ["git fetch --prune; kubectl get pods -n $NS", 'ask'],
  ['kubectl apply -f "https://example.invalid/m.yaml?a=1&b=2" --prune --all $EXTRA', 'deny'],
  ["kubectl scale -l 'a in (b;c)' deploy --replicas=0 $EXTRA", 'deny'],
  ["kubectl apply -f d.yaml \\\n  --prune $EXTRA", 'deny'],
  ["bash <<'EOF'\nkubectl delete ns x\nEOF", 'deny'],
  ["cat <<'A' <<'B'\none's\nA\ntwo's\nB\nkubectl delete ns x", 'deny'],
  ["echo a#b; kubectl delete ns x", 'deny'],
  ["echo done # kubectl delete ns x", 'allow'],
  ["ls {a,b}; kubectl get pods", 'allow'],
  ["kubectl get pods | xargs -I {} echo {}", 'ask'],
]
for (const [command, expected] of syntaxCases) {
  test(`production: ${JSON.stringify(command)}`, () => {
    _clearCache()
    assert.equal(decide(command, cfg, env).action, expected)
  })
}

// Which command on the line gets to read a heredoc.
const DOC = "<<'EOF'\nkubectl delete ns x\nEOF"
const heredocCases = [
  [`date; cat ${DOC}`, 'allow'],
  [`cat > doc.md ${DOC}\nnpm test`, 'allow'],
  [`git commit -F - ${DOC}\nnpm test && date`, 'allow'],
  [`cat > run.sh ${DOC}\ngit add run.sh`, 'allow'],
  [`cat ${DOC}\nbash other.sh`, 'allow'],
  [`cat ${DOC.replace('\n', ' | bash\n')}`, 'deny'],
  [`cat ${DOC.replace('\n', ' | grep -v x | ssh host\n')}`, 'deny'],
  [`cat > run.sh ${DOC}\nbash run.sh`, 'deny'],
  [`cat > run.sh ${DOC}\nbash ./*.sh`, 'deny'],
  [`cat > "$f" ${DOC}\nbash "$f"`, 'deny'],
  [`cat > run.sh ${DOC}\nchmod +x run.sh && ./run.sh`, 'deny'],
  [`cat > /tmp/run.sh ${DOC}\ncd /tmp; ssh host 'bash -s' < run.sh`, 'deny'],
  [`tee run.sh ${DOC}\nflock /tmp/l ./run.sh`, 'deny'],
  [`cat > a ${DOC}\nmv a b; ./b`, 'deny'],
  [`cat > notes.md ${DOC}\nbash notes.md`, 'deny'],
  [`cat > >(bash) ${DOC}`, 'deny'],
  [`bash fifo & cat > fifo ${DOC}`, 'deny'],
  [`{ cat ${DOC}\n} | bash`, 'deny'],
  [`while read -r l; do ssh host "$l"; done ${DOC}`, 'deny'],
  [`f() { bash; }\nf ${DOC}`, 'deny'],
  [`cat <<'A'; bash <<'B'\nhello\nA\nkubectl delete ns x\nB`, 'deny'],
  // Reached through a pipe, a copy, a default name or a directory.
  [`cat > run.sh ${DOC}\ncat run.sh | ssh host 'bash -s'`, 'deny'],
  [`cat > run.sh ${DOC}\nhead -1 run.sh | sudo -s`, 'deny'],
  [`cat > run.sh ${DOC}\ntr -d '\\r' < run.sh > b.sh; bash b.sh`, 'deny'],
  [`cat > run.sh ${DOC}\ncat run.sh | tee b.sh; bash b.sh`, 'deny'],
  [`cat > Makefile <<'EOF'\nclean:\n\tkubectl delete ns x\nEOF\nmake clean`, 'deny'],
  [`cat > d/run.sh ${DOC}\nfind d -type f -exec bash {} \\;`, 'deny'],
  [`cat > ~/.profile ${DOC}\nbash -lc 'echo hi'`, 'deny'],
  [`cat >& run.sh ${DOC}\nbash run.sh`, 'deny'],
  [`cat >&run.sh ${DOC}\nbash run.sh`, 'deny'],
  [`cat 1<>run.sh ${DOC}\nbash run.sh`, 'deny'],
  [`exec 3> run.sh; cat >&3 ${DOC}\nbash run.sh`, 'deny'],
  [`exec > run.sh\ncat ${DOC}\nbash run.sh`, 'deny'],
  [`cat > run.sh ${DOC}\nbash r[u]n.sh`, 'deny'],
  [`mkfifo p; coproc bash p; cat > p ${DOC}`, 'deny'],
  [`uniq - run.sh ${DOC}\nbash run.sh`, 'deny'],
  [`cat > run.sh ${DOC}\nout=$(bash run.sh)`, 'deny'],
  [`cat > run.sh ${DOC}\necho "$(./run.sh)"`, 'deny'],
  [`perl <<'EOF'\nprint \`kubectl delete ns x\`;\nEOF`, 'deny'],
  [`sed e ${DOC}`, 'deny'],
  [`cat ${DOC.replace('\n', ' | { cat; } | bash\n')}`, 'deny'],
  [`cat ${DOC.replace('\n', ' | (cat; date) | bash\n')}`, 'deny'],
  // A document stays one until something runs it.
  [`cat > notes.md ${DOC}\n. ./notes.md`, 'deny'],
  [`cat > notes.md ${DOC}\nsource notes.md`, 'deny'],
  [`cat > notes.md ${DOC}\nchmod +x notes.md && ./notes.md`, 'deny'],
  [`cat > notes.md ${DOC}\npython3 notes.md; bash`, 'deny'],
  [`cat > notes.md ${DOC}\ncat notes.md | bash`, 'deny'],
  [`cat > notes.md ${DOC}\nssh host < notes.md`, 'deny'],
  [`cat > notes.md ${DOC}\ncp notes.md run.sh; ./run.sh`, 'deny'],
  [`cat > notes.md ${DOC}\nflock l bash notes.md`, 'deny'],
  [`cat > notes.md ${DOC}\nout=$(bash notes.md)`, 'deny'],
  [`cat > d/notes.md ${DOC}\nrun-parts d`, 'deny'],
  [`cat > commands.txt ${DOC}\nparallel :::: commands.txt`, 'deny'],
  [`cat > commands.txt ${DOC}\nat -f commands.txt now`, 'deny'],
  [`cat > notes.md ${DOC}\nchmod +x notes.md; flock /tmp/l ./notes.md`, 'deny'],
  [`cat > notes.txt ${DOC}\nmake -f notes.txt`, 'deny'],
  [`cat > notes.md ${DOC}\nfind . -name notes.md -exec {} \\;`, 'deny'],
  [`cat > notes.md ${DOC}\ndd if=notes.md of=r.sh; bash r.sh`, 'deny'],
  // Inline code that runs the file.
  [`cat > run.sh ${DOC}\npython3 -c 'import subprocess; subprocess.run(["bash","run.sh"])'`, 'deny'],
  [`cat > run.sh ${DOC}\nperl -e 'system("bash run.sh")'`, 'deny'],
  [`cat > run.sh ${DOC}\npython3 - <<'P'\nimport os\nos.system("bash run.sh")\nP`, 'deny'],
  [`cat > run.sh ${DOC}\npython3 -c 'print(1)'`, 'allow'],
  [`cat > notes.md ${DOC}\nfor f in *; do bash $f; done`, 'deny'],
  [`cat > doc.md ${DOC}\ndiff <(sort a) <(sort b)`, 'allow'],
  [`cat > doc.md ${DOC}\nnpx prettier --write doc.md`, 'allow'],
  [`cat > doc.md ${DOC}\ngit add doc.md && npm test`, 'allow'],
  [`cat > doc.md ${DOC}\nfor f in *.md; do wc -l $f; done`, 'allow'],
  [`set -e\ncat ${DOC}\nnpm test`, 'allow'],
  [`cat > /tmp/notes.md ${DOC}\nnpm test > /tmp/out.log`, 'allow'],
  [`cat > doc.md ${DOC}\necho "built with $(npm --version)"`, 'allow'],
  [`cat > doc.md ${DOC}\necho "$(bash *.md)"`, 'deny'],
  [`cat > d/notes.md ${DOC}\nmytool d/`, 'deny'],
  [`cat > notes.md ${DOC}\nfind . -type f -exec bash {} \\;`, 'deny'],
  [`cat > notes.md ${DOC}\ngit mv notes.md r.sh; bash r.sh`, 'deny'],
  [`cat <<'A'; bash <<'B'\nkubectl delete ns x\nA\necho hello\nB`, 'allow'],
]
for (const [command, expected] of heredocCases) {
  test(`heredoc: ${JSON.stringify(command)}`, () => {
    _clearCache()
    assert.equal(decide(command, cfg, env).action, expected)
  })
}

// The first word after the flags is the verb, whatever the flags look like.
for (const flags of ['--namespace=default', '-n default', '-ndefault', '--context x -n default', '-v=6 --request-timeout=5s', '--insecure-skip-tls-verify', '--new-flag value', '--new-flag']) {
  test(`launched with ${flags}`, () => {
    _clearCache()
    assert.equal(decide(`ssh host 'kubectl ${flags} delete events --all'`, cfg, env).action, 'deny')
  })
}
const runsAnArgument = [
  "ssh h 'kubectl --selector=app=web,version=v1 delete pods'",
  "ssh h 'kubectl -l app=web,version=v1 delete pods'",
  "x=$(timeout 30 k \\\n delete pod x)",
  "for ((i=0;i<3;i++)) do kubectl delete pod x; done",
  "git rebase -x'kubectl delete ns x' main",
  "git rebase -ix 'kubectl delete ns x' main",
  "sed '1!e kubectl delete ns x' f",
  "sed '/a/Ie kubectl delete ns x' f",
  "sed 's/.*/kubectl delete ns x/e' f",
  "git -c core.pager='kubectl delete ns x' log",
  "sed -e's/.*/kubectl delete ns x/eg' f",
  "sed -ne's/.*/kubectl delete ns x/e' f",
  "sed --expression='s/.*/kubectl delete ns x/e' f",
  "sed -e'1e kubectl delete ns x' f",
]
for (const command of runsAnArgument) {
  test(`runs an argument: ${JSON.stringify(command)}`, () => {
    _clearCache()
    assert.equal(decide(command, cfg, env).action, 'deny')
  })
}
test('settings that run something else leave a mention alone', () => {
  for (const c of ["git -c core.pager=cat log -S 'kubectl delete'", "git -c core.editor=true commit -m 'explain kubectl delete'", 'git -c core.hooksPath=/dev/null commit -m "kubectl delete"', "sed 's/kubectl delete/kubectl get/' f", "sed -i 's/kubectl delete/kubectl get/; s/foo/example/' doc.md"]) {
    _clearCache()
    assert.equal(decide(c, cfg, env).action, 'allow', c)
  }
})
test('launched verbs that ask when run directly also ask here', () => {
  for (const c of ["ssh h 'kubectl run x --image=y'", "ssh h 'kubectl debug node/x'", "ssh h 'kubectl certificate approve x'"]) {
    _clearCache()
    assert.equal(decide(c, cfg, env).action, 'ask', c)
  }
})
test('a launched read with flags stays a read', () => {
  _clearCache()
  for (const c of ["ssh host 'kubectl --namespace=default get events'", "ssh host kubectl -n default get events"])
    assert.equal(decide(c, cfg, env).action, 'allow', c)
})

test('a long sed script does not stall the guard', () => {
  const started = performance.now()
  decide(`sed '${'s/a/b/;'.repeat(3000)}' f; kubectl get pods`, cfg, env)
  assert.ok(performance.now() - started < 1000, `${Math.round(performance.now() - started)} ms`)
})

test('many files and commands after a heredoc do not stall the guard', () => {
  const names = Array.from({ length: 5000 }, (_, i) => `f${i}.md`).join(' ')
  const started = performance.now()
  decide(`cat <<'E' | tee ${names}\nkubectl delete ns x\nE\n${'cp a b;'.repeat(3000)}`, cfg, env)
  assert.ok(performance.now() - started < 2000, `${Math.round(performance.now() - started)} ms`)
})

test('repeated syntax does not stall the guard', () => {
  for (const unit of ['find . -exec ', 'find . -exec git -c ', 'ssh h kubectl --a ', 'k -n ', "cat <<'E' ; ", '( ', '{ ', '$( ', '"$( ', '<( ', 'sudo -u ', 'x=( ', 'env ', '-', '\\\n', '${ ', 'cat > a; mv a b; ', 'cp a b; ', 'cat <<E | tee a b; ', "sed 's/a/b/;", 's/a/b/;']) {
    _clearCache()
    const started = performance.now()
    decide(unit.repeat(2000) + 'echo kubectl', cfg, env)
    const ms = performance.now() - started
    assert.ok(ms < 2000, `${JSON.stringify(unit)} took ${Math.round(ms)} ms`)
  }
})

// The current context is local, but the command goes somewhere else.
const retargetCases = [
  ["kubectl delete ns x \\\n  --context prod-eu", 'deny'],
  ["export KUBECONFIG=/etc/prod.yaml && kubectl delete ns x", 'deny'],
  ["unset KUBECONFIG; kubectl delete ns x", 'deny'],
  ["kubectx prod-eu && kubectl delete ns x", 'deny'],
  ["sudo kubectl delete ns x", 'deny'],
  ["kubectl --cluster prod-eu delete ns x", 'deny'],
  ["kubectl -s https://10.0.0.5:6443 delete ns x", 'deny'],
  ["kubectl delete ns x", 'allow'],
  ["ssh prod-bastion <<'EOF'\nkubectl delete ns x\nEOF", 'deny'],
  ["sudo bash <<'EOF'\nkubectl delete ns x\nEOF", 'deny'],
  ["bash <<'EOF'\nkubectl delete ns x\nEOF", 'allow'],
  ["KUBECONFIG=./other.yaml kubectl delete ns x", 'deny'],
  ["kubectl apply -f <(envsubst < d.yaml) --context prod-eu", 'ask'],
  ["docker exec -i c sh <<'EOF'\nkubectl delete ns x\nEOF", 'deny'],
  ["ssh host uptime; kubectl delete ns x", 'allow'],
  ["KUBECONFIG=/etc/prod.yaml bash <<'EOF'\nkubectl delete ns x\nEOF", 'deny'],
  ["source .venv/bin/activate && kubectl --context minikube delete ns x", 'allow'],
]
for (const [command, expected] of retargetCases) {
  test(`local: ${JSON.stringify(command)}`, () => {
    _clearCache()
    assert.equal(decide(command, cfg, { KUBECONFIG: localKubeconfig }).action, expected)
  })
}

test('multiline git and grep command with a quoted guarded mention is allowed', () => {
  _clearCache()
  const command = `cd /tmp/work
git diff > /tmp/work/out.patch
wc -l /tmp/work/out.patch
echo "=== markers"
grep -c 'kubectl config current-context' /tmp/work/notes.md 2>/dev/null || true
grep -c 'Rate limits and search lag' /tmp/work/notes.md 2>/dev/null || true
tree=$(git rev-parse HEAD^{tree}); echo "tree $tree"
git apply --3way --check /tmp/work/out.patch 2>&1 | head -10; echo "rc=$?"`
  assert.equal(decide(command, cfg, env).action, 'allow')
})

test('unresolvable kubeconfig is treated as production', () => {
  _clearCache()
  assert.equal(decide('kubectl delete pod x', cfg, { KUBECONFIG: join(dir, 'missing') }).action, 'deny')
})

test('context name never reaches model-facing text by default', () => {
  _clearCache()
  for (const command of ['kubectl delete pod x', 'kubectl apply -f d.yaml', 'kubectl get secret db -o yaml']) {
    const { reason } = decide(command, cfg, env)
    assert.ok(!reason.includes(PROD_CONTEXT), `leaked context name in: ${reason}`)
    assert.match(reason, /ctx#[0-9a-f]{8}/)
  }
})

test('opt-in reveals the real name', () => {
  _clearCache()
  const { reason } = decide('kubectl delete pod x', { ...cfg, showContextNames: true }, env)
  assert.ok(reason.includes(PROD_CONTEXT))
})

test('use-context chain: delete resolved pre-switch no longer slips through', () => {
  _clearCache()
  const localConfig = join(dir, 'local-chain')
  writeFileSync(localConfig, 'apiVersion: v1\nkind: Config\ncurrent-context: minikube\n')
  // Ambient context is local: pre-fix, the delete was judged against minikube
  // and allowed, while at runtime the switch happens first. Now use-context
  // itself asks, surfacing the whole chain for approval.
  const verdict = decide('kubectl config use-context prod-eu && kubectl delete pod x', cfg, { KUBECONFIG: localConfig })
  assert.equal(verdict.action, 'ask')
})

test('inline KUBECONFIG cannot smuggle a production context past a local shell', () => {
  _clearCache()
  const localConfig = join(dir, 'local')
  writeFileSync(localConfig, 'apiVersion: v1\nkind: Config\ncurrent-context: minikube\n')
  // Ambient env points somewhere harmless; the command redirects it inline.
  const verdict = decide(`KUBECONFIG=${kubeconfig} kubectl delete pod x`, cfg, { KUBECONFIG: localConfig })
  assert.equal(verdict.action, 'deny')
})

test('inline KUBECONFIG pointing at a local cluster is still exempt', () => {
  _clearCache()
  const localConfig = join(dir, 'local2')
  writeFileSync(localConfig, 'apiVersion: v1\nkind: Config\ncurrent-context: minikube\n')
  const verdict = decide(`KUBECONFIG=${localConfig} kubectl delete pod x`, cfg, { KUBECONFIG: kubeconfig })
  assert.equal(verdict.action, 'allow')
})

test('long input does not stall the synchronous guard', () => {
  for (const text of ['\n'.repeat(100_000), 'k '.repeat(50_000), 'foo kubectl ' + '-a b '.repeat(20_000), '<('.repeat(5_000)]) {
    const started = performance.now()
    decide(`${text}\nkubectl get pods`, cfg, env)
    assert.ok(performance.now() - started < 1500, JSON.stringify(text.slice(0, 20)))
  }
})
