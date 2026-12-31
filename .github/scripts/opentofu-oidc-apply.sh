#!/usr/bin/env bash
set -euo pipefail
# Only the fixed reviewed-main module entrypoints may reach this script.
# The saved plan remains on the ephemeral runner and is never uploaded.
umask 077
export TF_IN_AUTOMATION=true TF_LOG=OFF
fail() { printf '::error::%s (raw response withheld).\n' "$1"; exit 1; }
[[ "${GITHUB_REPOSITORY:-}" == 'aletheia-works/.github' &&
   "${GITHUB_REF:-}" == 'refs/heads/main' ]] || fail 'Unexpected Apply entrypoint'
case "${GITHUB_WORKFLOW_REF:-}" in
  aletheia-works/.github/.github/workflows/dotgithub-terraform-apply.yml@refs/heads/main)
    module=dotgithub
    expected_scope='aletheia-works/.github'
    ;;
  aletheia-works/.github/.github/workflows/org-terraform-apply.yml@refs/heads/main)
    module=github-org
    expected_scope="$(printf '%s\n' aletheia-works/{.github,coi-serviceworker,formicarium,paludarium,vivarium})"
    ;;
  *) fail 'Unexpected Apply entrypoint' ;;
esac
[[ "${GITHUB_EVENT_NAME:-}" == push || "${GITHUB_EVENT_NAME:-}" == workflow_dispatch ]] || fail 'Unexpected Apply event'
[[ "${PWD##*/}" == "$module" && -n "${GH_TOKEN:-}" && -n "${RUNNER_TEMP:-}" ]] || fail 'Unexpected module or missing token'
[[ "${TF_STATE_PASSPHRASE:-}" =~ ^[0-9a-f]{64}$ ]] || fail 'Missing or invalid state passphrase'
[[ -f terraform.tfstate && ! -L terraform.tfstate ]] || fail 'Encrypted state file missing'
if ! jq -es '
  length == 1 and (.[0] | type == "object" and
    (.encryption_version | type == "string" and length > 0) and
    (.encrypted_data | type == "string" and length > 0) and
    (.meta | type == "object") and
    ((has("version") or has("resources") or has("outputs")) | not))
' terraform.tfstate >/dev/null 2>&1; then
  fail 'Expected encrypted recorded state'
fi
plan_dir="$RUNNER_TEMP/$module-oidc-apply"
plan="$plan_dir/plan"
export GITHUB_TOKEN="$GH_TOKEN" REST_API_BEARER="$GH_TOKEN"
TF_ENCRYPTION="$(cat <<EOF
key_provider "pbkdf2" "state" {
  passphrase = "${TF_STATE_PASSPHRASE}"
}
method "aes_gcm" "state" {
  keys = key_provider.pbkdf2.state
}
state {
  method = method.aes_gcm.state
}
plan {
  method = method.aes_gcm.state
}
EOF
)"
export TF_ENCRYPTION
unset TF_STATE_PASSPHRASE

case "${1:-}" in
  prepare)
    # Check scope with the same provider token before marking Apply pending.
    # Do not introduce a second network failure point after the marker.
    if ! repos="$(gh api --method GET installation/repositories --paginate --jq '.repositories[].full_name' 2>/dev/null | LC_ALL=C sort)"; then
      fail 'Could not verify Apply token repository scope'
    fi
    [[ "$repos" == "$expected_scope" ]] || fail 'Unexpected Apply token repository scope'
    [[ "${REQUIRE_NO_CHANGES:-}" == true || "${REQUIRE_NO_CHANGES:-}" == false ]] || fail 'Invalid no-change gate'
    mkdir -m 700 "$plan_dir" || fail 'Saved Plan directory already exists'
    if ! tofu init -input=false -lockfile=readonly -no-color > "$plan_dir/init.log" 2>&1; then
      fail 'OpenTofu initialization failed'
    fi
    if ! tofu validate -no-color > "$plan_dir/validate.log" 2>&1; then
      fail 'OpenTofu validation failed'
    fi
    code=0
    tofu plan -input=false -no-color -detailed-exitcode -out="$plan" -var=github_owner=aletheia-works > "$plan_dir/plan.log" 2>&1 || code=$?
    [[ "$code" == 0 || "$code" == 2 ]] || fail 'OpenTofu Plan failed'
    [[ -f "$plan" && ! -L "$plan" ]] || fail 'Saved Plan missing'
    if [[ "$REQUIRE_NO_CHANGES" == true && "$code" != 0 ]]; then
      fail 'Initial OIDC Apply requires a no-change Plan'
    fi
    if [[ "$module" == github-org ]]; then
      # Inspect the effective saved Plan, including old grants being removed.
      # Never print or persist the decrypted JSON.
      if ! tofu show -json "$plan" 2>/dev/null | jq -e --arg scope "$expected_scope" '
        ($scope | split("\n") | map(split("/")[1])) as $allowed |
        def in_scope: type == "string" and (. as $repo | $allowed | index($repo) != null);
        (.variables.maintainer_repositories.value | type == "array" and all(.[]; in_scope)) and
        all(.resource_changes[]? | select(.type == "github_team_repository");
          (.change.after_unknown.repository // false | not) and
          all([.change.before, .change.after][] | select(. != null); .repository | in_scope))
      ' >/dev/null 2>&1; then
        fail "Organization Plan repository scope could not be verified"
      fi
    fi
    printf 'PASS: saved Plan (exit %s)\n' "$code"
    ;;
  apply)
    [[ -f "$plan" && ! -L "$plan" ]] || fail 'Saved Plan missing'
    # The machine-readable UI includes sensitive values and raw diagnostics.
    # Keep it private; emit counts and allowlisted classifications only.
    code=0
    tofu apply -json -input=false -no-color "$plan" > "$plan_dir/apply.log" 2>&1 || code=$?
    if summary="$(jq -Rsc '
      def diagnostic_class:
        ((.diagnostic.summary // "") + " " + (.diagnostic.detail // "")) |
        if test("rate.limit|too many requests|(^|[^0-9])429([^0-9]|$)"; "i") then "rate-limit"
        elif test("unauthorized|forbidden|permission denied|(^|[^0-9])(401|403)([^0-9]|$)"; "i") then "authorization"
        elif test("timeout|timed out|connection refused|connection reset|no such host"; "i") then "network"
        elif test("local-exec provisioner|remote-exec provisioner"; "i") then "provisioner"
        elif test("(^|[^0-9])(404|409|422)([^0-9]|$)"; "i") then "API rejected request"
        elif test("(^|[^0-9])5[0-9]{2}([^0-9]|$)"; "i") then "server error"
        else "other" end;
      def count_field: type == "number" and . >= 0 and . == floor;
      [split("\n")[] | fromjson? | select(type == "object")] |
      {
        errors: ([.[] | select(.type == "diagnostic" and (.diagnostic | type) == "object" and .diagnostic.severity == "error")] | length),
        classes: ([.[] | select(.type == "diagnostic" and (.diagnostic | type) == "object" and .diagnostic.severity == "error") | try diagnostic_class catch "other"] | unique),
        failed_actions: ([.[] | select(.type == "apply_errored") |
          (.hook.action // "unknown") |
          if IN("create", "read", "update", "replace", "delete", "noop") then . else "unknown" end] |
          group_by(.) | map({key: .[0], value: length}) | from_entries),
        failed_resource_types: ([.[] | select(.type == "apply_errored") |
          (.hook.resource.resource_type // "unknown") |
          if IN("github_repository", "github_repository_ruleset", "github_issue_label", "github_organization_settings", "github_actions_organization_permissions", "github_actions_organization_workflow_permissions", "restapi_object", "github_membership", "github_team", "github_organization_role_team", "github_team_membership", "github_team_repository", "terraform_data") then . else "unknown" end] |
          group_by(.) | map({key: .[0], value: length}) | from_entries),
        changes: ([.[] | select(.type == "change_summary" and (.changes | type) == "object" and .changes.operation == "apply") | .changes |
          select((.add | count_field) and (.change | count_field) and (.remove | count_field)) |
          {add, change, remove}] | last)
      }
    ' "$plan_dir/apply.log" 2>/dev/null)"; then
      printf 'Apply diagnostics (exit %s): %s\n' "$code" "$summary"
    else
      printf '::warning::Apply diagnostic summary unavailable (exit %s); raw response withheld.\n' "$code"
    fi
    [[ "$code" == 0 ]] || fail 'OpenTofu Apply failed; reconcile the pending state'
    echo 'PASS: saved Plan applied'
    ;;
  *) fail 'Unknown Apply stage' ;;
esac
