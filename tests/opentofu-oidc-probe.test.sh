#!/usr/bin/env bash
# Validate labeler configuration and exercise the probe with fake gh and tofu,
# without credentials, networking, production state, or actual provider calls.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/bin"
export PATH="$tmp/bin:$PATH"
export GH_TOKEN=synthetic-probe-token GITHUB_TOKEN=synthetic-probe-token
export FIXTURE_TRACE="$tmp/trace"
# Inspect the specific job and mint step, rather than matching permissions
# present in unrelated jobs. The isolated read probe never gets state secrets.
verify_read_probe() {
  local json
  json="$(yq -o=json '.' "$1")" || return 2
  jq -e '
    . as $workflow |
    [$workflow.jobs["plan-probe"].steps[] | select(.name == "Plan reviewed main against recorded state")] as $plan |
    .jobs.probe as $probe |
    [$probe.steps[] | select(.id == "app")] as $mint |
    ($mint | length) == 1 and
    ($mint[0].uses | startswith("actions/create-github-app-token@")) and
    $mint[0].with == {
      "client-id": "${{ vars.BOT_CLIENT_ID }}",
      "owner": "aletheia-works",
      "repositories": ".github",
      "permission-organization-administration": "write",
      "permission-members": "read",
      "permission-organization-custom-org-roles": "read",
      "permission-administration": "write",
      "permission-actions": "read"
    } and
    ($plan | length) == 1 and
    $plan[0].run == "bash .github/scripts/opentofu-oidc-live-plan.sh" and
    $plan[0].env.TF_STATE_PASSPHRASE == "${{ secrets.TF_STATE_PASSPHRASE }}" and
    ($workflow | del(.jobs["plan-probe"].steps[] | select(.name == "Plan reviewed main against recorded state") | .env.TF_STATE_PASSPHRASE) | tostring | contains("TF_STATE_PASSPHRASE") | not)
  ' <<< "$json" >/dev/null
}
verify_read_probe .github/workflows/opentofu.yml
# A different job must not be able to satisfy the isolated probe's contract.
yq 'del(.jobs.probe.steps[] | select(.id == "app") | .with."permission-actions")' \
  .github/workflows/opentofu.yml > "$tmp/missing-probe-permission.yml"
if verify_read_probe "$tmp/missing-probe-permission.yml"; then
  echo 'FAIL: accepted missing read-probe permission'
  exit 1
fi
# The sole permitted passphrase reference is the exact Plan step.
# Test leaks through inherited env, other jobs, and other steps.
# shellcheck disable=SC2016 # GitHub expression is literal.
for mutation in \
  '.env.TF_STATE_PASSPHRASE = "synthetic"' \
  '.jobs["variables-probe"].env.TF_STATE_PASSPHRASE = "synthetic"' \
  '.jobs["plan-probe"].env.TF_STATE_PASSPHRASE = "synthetic"' \
  '.jobs["plan-probe"].steps[0].env.ALIAS = "${{ secrets.TF_STATE_PASSPHRASE }}"' \
  'del(.jobs["plan-probe"].steps[] | select(.name == "Plan reviewed main against recorded state") | .env.TF_STATE_PASSPHRASE)'; do
  yq -o=json '.' .github/workflows/opentofu.yml | jq "$mutation" > "$tmp/invalid-passphrase.yml"
  actual=0
  verify_read_probe "$tmp/invalid-passphrase.yml" || actual=$?
  if [ "$actual" -ne 1 ]; then
    echo 'FAIL: expected passphrase placement to be rejected'
    exit 1
  fi
done
echo 'PASS: single-step passphrase placement and negative fixtures'

if grep -Eq 'private-key:|TF_TOKEN_GITHUB|tofu apply' .github/workflows/opentofu.yml; then exit 1; fi


# Parse YAML with Mike Farah yq v4; compare literal strings using jq.
# Optional iteration accommodates other valid labeler rule types.
# Status 0 matches, 1 does not match, and 2 denotes a YAML parse failure.
verify_labeler() {
  local json
  json="$(yq -o=json '.' "$1")" || return 2
  jq -e 'any(.["scope: ci"][]? | .["changed-files"][]? | .["any-glob-to-any-file"][]?; . == ".github/scripts/**")' <<< "$json" >/dev/null
}
expect_labeler_status() {
  local file="$1" expected="$2" actual=0
  verify_labeler "$file" || actual=$?
  if [ "$actual" -ne "$expected" ]; then
    printf 'FAIL: labeler check for %s returned %s, expected %s\n' "$file" "$actual" "$expected"
    exit 1
  fi
}
expect_labeler_status .github/labeler.yml 0
for glob in '.github/scripts/**' '.github/scripts/opentofu-oidc-probe.sh' '.github/scripts/*.sh' ''; do
  # JSON is valid YAML. Include unrelated rules ahead of the candidate.
  jq -n --arg glob "$glob" '{"scope: ci":[{"head-branch":["^ci/"]},{"changed-files":[{"any-glob-to-all-files":["docs/**"]},{"any-glob-to-any-file":[$glob]}]}]}' > "$tmp/labeler-glob.yml"
  expected=1
  if [ "$glob" = '.github/scripts/**' ]; then expected=0; fi
  expect_labeler_status "$tmp/labeler-glob.yml" "$expected"
done
printf '%s\n' 'scope: ci: [' > "$tmp/labeler-malformed.yml"
expect_labeler_status "$tmp/labeler-malformed.yml" 2 2>/dev/null
echo 'PASS: literal labeler glob, mixed rules, narrowed and malformed fixtures'

cat > "$tmp/bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[ "$1" = api ] && [ "$2" = --method ] && [ "$3" = GET ] || exit 99
endpoint="$4"
shift 4
# Validate the real probe's CLI contract rather than blindly accepting
# flags that may affect pagination, output selection, or HTTP status.
case "$endpoint" in
  installation/repositories)
    [ "$#" = 3 ] && [ "$1" = --paginate ] && [ "$2" = --jq ] &&
      [ "$3" = '.repositories[].full_name' ] || exit 98 ;;
  orgs/aletheia-works/actions/permissions|orgs/aletheia-works/actions/permissions/workflow|'orgs/aletheia-works/teams?per_page=1'|orgs/aletheia-works/organization-roles|'repos/aletheia-works/.github/actions/runs?per_page=1')
    [ "$#" = 1 ] && [ "$1" = --silent ] || exit 98 ;;
  'repos/aletheia-works/.github/rulesets?includes_parents=false')
    [ "$#" = 2 ] && [ "$1" = --paginate ] && [ "$2" = --slurp ] || exit 98 ;;
  orgs/aletheia-works/actions/policies)
    [ "$#" = 1 ] && [ "$1" = --include ] || exit 98 ;;
  *) [ "$#" = 0 ] || exit 98 ;;
esac
printf '%s\n' "$endpoint" >> "$FIXTURE_TRACE"
case "$endpoint" in
  installation/repositories)
    case "$CASE" in
      install_error) echo 'PRIVATE-FIXTURE installation error' >&2; exit 1 ;;
      scope) printf '%s\n' aletheia-works/.github aletheia-works/other ;;
      *) echo aletheia-works/.github ;;
    esac ;;
  orgs/aletheia-works/actions/permissions|orgs/aletheia-works/actions/permissions/workflow|'orgs/aletheia-works/teams?per_page=1') ;;
  orgs/aletheia-works/organization-roles)
    if [ "$CASE" = roles ]; then echo 'PRIVATE-FIXTURE missing role permission' >&2; exit 1; fi ;;
  'repos/aletheia-works/.github/actions/runs?per_page=1')
    if [ "$CASE" = runs ]; then echo 'PRIVATE-FIXTURE actions denied' >&2; exit 1; fi ;;
  repos/aletheia-works/.github)
    if [ "$CASE" = repo_fields ]; then
      printf '%s\n' '{"name":"PRIVATE-FIXTURE"}'
    else
      cat <<'JSON'
{"allow_merge_commit":true,"allow_squash_merge":true,"allow_rebase_merge":true,"allow_auto_merge":true,"delete_branch_on_merge":true,"web_commit_signoff_required":true,"security_and_analysis":{"secret_scanning":{"status":"enabled"},"secret_scanning_push_protection":{"status":"enabled"}}}
JSON
    fi ;;
  'repos/aletheia-works/.github/rulesets?includes_parents=false')
    printf '%s\n' '[[{"id":99,"name":"other"}],[{"id":42,"name":"main"}]]' ;;
  repos/aletheia-works/.github/rulesets/42)
    case "$CASE" in
      ruleset_fields) printf '%s\n' '{"id":42,"name":"main"}' ;;
      no_bypass) printf '%s\n' '{"id":42,"name":"main","rules":[],"conditions":{}}' ;;
      *) printf '%s\n' '{"id":42,"name":"main","rules":[],"conditions":{},"bypass_actors":[]}' ;;
    esac ;;
  orgs/aletheia-works/actions/policies)
    case "$CASE" in
      denied) printf '%s\n' 'HTTP/2.0 403 Forbidden' 'X-RateLimit-Remaining: 100' '' '{"message":"Resource not accessible by integration","private":"PRIVATE-FIXTURE"}'; exit 1 ;;
      exhausted) printf '%s\n' 'HTTP/2.0 403 Forbidden' 'X-RateLimit-Remaining: 0' '' '{"message":"Resource not accessible by integration"}'; exit 1 ;;
      rate_limited) printf '%s\n' 'HTTP/2.0 403 Forbidden' '' '{"message":"rate limit exceeded"}'; exit 1 ;;
      secondary_stderr) printf '%s\n' 'HTTP/2.0 403 Forbidden' '' '{"message":"Resource not accessible by integration"}'; echo 'secondary rate limit PRIVATE-FIXTURE' >&2; exit 1 ;;
      denied_stderr) printf '%s\n' 'HTTP/2.0 403 Forbidden'; echo 'Resource not accessible by integration PRIVATE-FIXTURE' >&2; exit 1 ;;
      wrong_status_denial) printf '%s\n' 'HTTP/2.0 404 Not Found' '' '{"message":"Resource not accessible by integration"}'; exit 1 ;;
      request_timeout) printf '%s\n' 'HTTP/2.0 408 Request Timeout'; exit 1 ;;
      interrupted_response) printf '%s\n' 'HTTP/2.0 200 OK'; echo 'PRIVATE-FIXTURE connection interrupted' >&2; exit 1 ;;
      outage) printf '%s\n' 'HTTP/2.0 500 Server Error'; exit 1 ;;
      too_many) printf '%s\n' 'HTTP/2.0 429 Too Many Requests' 'Retry-After: 60'; exit 1 ;;
      forbidden) printf '%s\n' 'HTTP/2.0 403 Forbidden' '' '{"message":"Organization policy denial","private":"PRIVATE-FIXTURE"}'; exit 1 ;;
      missing) printf '%s\n' 'HTTP/2.0 404 Not Found'; exit 1 ;;
      unauthorized) printf '%s\n' 'HTTP/2.0 401 Unauthorized'; exit 1 ;;
      bad_status) printf '%s\n' 'HTTP/2.0 PRIVATE-FIXTURE Unexpected'; exit 1 ;;
      timeout) echo 'PRIVATE-FIXTURE timeout' >&2; exit 1 ;;
      *) printf '%s\n' 'HTTP/2.0 200 OK' '' '[]' ;;
    esac ;;
  orgs/aletheia-works)
    if [ "$CASE" = no_billing ]; then
      printf '%s\n' '{"id":123,"default_repository_permission":"read"}'
    else
      printf '%s\n' '{"id":123,"default_repository_permission":"read","billing_email":"PRIVATE-FIXTURE@example.invalid"}'
    fi ;;
  *) echo "Unexpected endpoint" >&2; exit 99 ;;
esac
EOF

cat > "$tmp/bin/tofu" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
workdir="$(printf '%s' "$1" | sed 's/^-chdir=//')"
[ "$workdir" != "$1" ] && [ -f "$workdir/.terraform.lock.hcl" ]
command="$2"
printf 'tofu:%s\n' "$command" >> "$FIXTURE_TRACE"
case "$command" in
  init)
    [[ " $* " == *" -lockfile=readonly "* ]]
    [[ " $* " == *" -backend=false "* ]]
    if grep -q 'version *=' "$workdir/main.tf"; then exit 98; fi
    if [ "$CASE" = init_error ]; then echo 'PRIVATE-FIXTURE init error'; exit 1; fi ;;
  plan)
    [[ " $* " == *" -detailed-exitcode "* ]]
    [[ " $* " != *" -out="* ]]
    [ "$TF_VAR_billing_email" = PRIVATE-FIXTURE@example.invalid ]
    [ "$TF_VAR_org_id" = 123 ]
    if [ "$CASE" = bad_plan ]; then echo 'Plan: 3 to import, 1 to add, 0 to change, 0 to destroy.'; exit 2; fi
    if [ "$CASE" = state ]; then touch "$workdir/terraform.tfstate"; fi
    echo 'Plan: 3 to import, 0 to add, 0 to change, 0 to destroy.'
    exit 2 ;;
  *) exit 99 ;;
esac
EOF
chmod +x "$tmp/bin/gh" "$tmp/bin/tofu"

case_count=0

run_case() {
  local fixture="$1" expected_status="$2" expected_message="$3"
  local result=0
  : > "$FIXTURE_TRACE"
  CASE="$fixture" bash .github/scripts/opentofu-oidc-probe.sh > "$tmp/out" 2>&1 || result=$?
  if [ "$result" -ne "$expected_status" ] || ! grep -Fq "$expected_message" "$tmp/out"; then
    echo "FAIL fixture=$fixture status=$result expected=$expected_status"
    cat "$tmp/out"
    exit 1
  fi
  if grep -Fq PRIVATE-FIXTURE "$tmp/out"; then
    echo "FAIL fixture=$fixture leaked private response"
    exit 1
  fi
  if [ "$expected_status" = 0 ]; then
    grep -Fq 'tofu:plan' "$FIXTURE_TRACE"
    grep -Fq 'Full infrastructure permissions and apply remain unverified.' "$tmp/out"
    if grep -Eq '::warning::|::error::' "$tmp/out"; then
      echo "FAIL fixture=$fixture unexpectedly reported incomplete coverage"
      cat "$tmp/out"
      exit 1
    fi
  fi
  case_count=$((case_count + 1))
  echo "PASS: fixture $fixture"
}

run_case success 0 'PASS: OpenTofu import-only plan (3 imports, 0 changes), no state persisted'
run_case install_error 1 'Could not verify installation repository scope'
run_case scope 1 'Unexpected installation repository scope'
run_case roles 1 'Could not read organization roles'
run_case runs 1 'Could not read repository Actions workflow runs'
run_case repo_fields 1 'repository configuration read coverage is incomplete'
run_case ruleset_fields 1 'Managed main ruleset response has unexpected fields'
run_case no_bypass 1 'Ruleset bypass actors are not exposed'
run_case denied 1 'explicit integration-permission denial (HTTP 403)'
run_case exhausted 1 'HTTP 403); retry after service recovery or rate-limit reset'
run_case rate_limited 1 'HTTP 403); retry after service recovery or rate-limit reset'
run_case secondary_stderr 1 'HTTP 403); retry after service recovery or rate-limit reset'
run_case denied_stderr 1 'explicit integration-permission denial (HTTP 403)'
run_case wrong_status_denial 1 'HTTP 404); review endpoint availability, authentication and permission configuration'
run_case request_timeout 1 'HTTP 408); retry after service recovery or rate-limit reset'
run_case interrupted_response 1 'HTTP 200); investigate the unexpected response'
run_case outage 1 'HTTP 500); retry after service recovery or rate-limit reset'
run_case too_many 1 'HTTP 429); retry after service recovery or rate-limit reset'
run_case forbidden 1 'HTTP 403); review endpoint availability, authentication and permission configuration'
run_case missing 1 'HTTP 404); review endpoint availability, authentication and permission configuration'
run_case unauthorized 1 'HTTP 401); review endpoint availability, authentication and permission configuration'
run_case bad_status 1 'failed without a reliable HTTP status; check connectivity before retrying'
run_case timeout 1 'failed without a reliable HTTP status; check connectivity before retrying'
run_case no_billing 1 'cannot access all required organization settings'
run_case init_error 1 'Probe provider initialization failed'
run_case bad_plan 1 'did not produce the expected import-only plan'
run_case state 1 'Unexpected state file in the probe'
echo "All $case_count OIDC probe regression cases passed."
