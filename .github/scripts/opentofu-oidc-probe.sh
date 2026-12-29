#!/usr/bin/env bash
set -euo pipefail
# No mutation API, persisted state, production artifacts, or apply.
# API responses and diagnostics are intentionally withheld from public logs.
export TF_IN_AUTOMATION=true TF_LOG=OFF
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

fail() {
  printf '::error::%s (raw response withheld).\n' "$1"
  exit 1
}

check() {
  local label="$1" endpoint="$2"
  if gh api --method GET "$endpoint" --silent >/dev/null 2>&1; then
    printf 'PASS: %s\n' "$label"
  else
    fail "Could not read $label"
  fi
}

# Confirm that the GitHub App token is restricted to this repo.
if ! gh api --method GET installation/repositories --paginate \
  --jq '.repositories[].full_name' > "$tmp/repos" 2>/dev/null; then
  fail 'Could not verify installation repository scope'
fi
if [ "$(cat "$tmp/repos")" != "aletheia-works/.github" ]; then
  fail 'Unexpected installation repository scope'
fi
echo "PASS: repository scope is .github only"

check 'organization Actions permissions' 'orgs/aletheia-works/actions/permissions'
check 'organization default workflow permissions' 'orgs/aletheia-works/actions/permissions/workflow'
check 'organization teams' 'orgs/aletheia-works/teams?per_page=1'
check 'organization roles' 'orgs/aletheia-works/organization-roles'

# A public repository GET alone proves little: inspect managed fields
# without printing their values. Missing privileged fields are explicitly
# incomplete coverage, not evidence of write capability.
if ! gh api --method GET repos/aletheia-works/.github > "$tmp/repo.json" 2>/dev/null; then
  fail 'Could not read repository settings'
fi
if jq -e '([.allow_merge_commit, .allow_squash_merge, .allow_rebase_merge,
  .allow_auto_merge, .delete_branch_on_merge, .web_commit_signoff_required]
  | all(type == "boolean")) and
  (.security_and_analysis.secret_scanning.status | type == "string") and
  (.security_and_analysis.secret_scanning_push_protection.status | type == "string")' \
  "$tmp/repo.json" >/dev/null 2>&1; then
  echo "PASS: selected managed repository settings are readable"
else
  echo "::warning::Repository settings response lacks selected managed fields; repository configuration read coverage is incomplete."
fi

# Test an individual repository-owned ruleset as well as the list.
if ! gh api --method GET 'repos/aletheia-works/.github/rulesets?includes_parents=false' \
  --paginate --slurp > "$tmp/rulesets.json" 2>/dev/null; then
  fail 'Could not list repository rulesets'
fi
if ! ruleset_id="$(jq -er '[.[][] | select(.name == "main")] |
  if length == 1 and (.[0].id | type == "number") then .[0].id else error("unexpected ruleset") end' \
  "$tmp/rulesets.json" 2>/dev/null)"; then
  fail 'Could not identify the managed main ruleset'
fi
if ! gh api --method GET "repos/aletheia-works/.github/rulesets/$ruleset_id" \
  > "$tmp/ruleset.json" 2>/dev/null; then
  fail 'Could not read managed main ruleset'
fi
if ! jq -e --argjson id "$ruleset_id" '(.id == $id) and (.name == "main")
  and (.rules | type == "array") and (.conditions | type == "object")' \
  "$tmp/ruleset.json" >/dev/null 2>&1; then
  fail 'Managed main ruleset response has unexpected fields'
fi
echo "PASS: managed main ruleset rules and conditions are readable"
if ! jq -e '.bypass_actors | type == "array"' "$tmp/ruleset.json" >/dev/null 2>&1; then
  echo "::warning::Ruleset bypass actors are not exposed; GitHub documents that field as requiring write access. Full ruleset read remains unverified."
fi

# GET on Actions event policies is documented to require organization
# Administration write. Only an explicit 403 integration-permission
# denial is an expected limitation; outages, rate limits, and other
# failures are inconclusive and must fail this experiment.
if gh api --method GET orgs/aletheia-works/actions/policies --include \
  > "$tmp/policies.response" 2> "$tmp/policies.error"; then
  echo "PASS: Actions event policies list read"
else
  status="$(awk '/^HTTP\// {print $2; exit}' "$tmp/policies.response")"
  rate_limited=false
  if grep -Eiq '^(retry-after:|x-ratelimit-remaining: *0[[:space:]]*$)' "$tmp/policies.response" ||
    grep -Eiq 'rate limit exceeded|secondary rate limit' "$tmp/policies.response" "$tmp/policies.error"; then
    rate_limited=true
  fi
  if [ "$status" = 403 ] &&
    grep -Fiq 'Resource not accessible by integration' "$tmp/policies.response" "$tmp/policies.error" &&
    [ "$rate_limited" = false ]; then
    echo "::warning::Actions event policies list returned an explicit integration-permission denial (HTTP 403). Full infrastructure read/apply remains unverified."
  elif [[ "$status" =~ ^[1-5][0-9][0-9]$ ]]; then
    # Only the validated numeric status is safe to expose.
    if [ "$status" = 408 ] || [ "$status" = 429 ] || [[ "$status" == 5?? ]] || { [ "$status" = 403 ] && [ "$rate_limited" = true ]; }; then
      fail "Actions event policies read failed (HTTP $status); retry after service recovery or rate-limit reset"
    elif [[ "$status" == 4?? ]]; then
      fail "Actions event policies read failed (HTTP $status); review endpoint availability, authentication and permission configuration"
    else
      fail "Actions event policies read failed (HTTP $status); investigate the unexpected response"
    fi
  else
    fail 'Actions event policies read failed without a reliable HTTP status; check connectivity before retrying'
  fi
fi

# Check the response fields needed by the provider without printing
# private billing or organization member information.
if ! org="$(gh api --method GET orgs/aletheia-works 2>/dev/null)"; then
  fail 'Could not read organization settings'
fi
if ! jq -e '(.billing_email | type == "string" and length > 0) and (.default_repository_permission | type == "string") and (.id | type == "number")' >/dev/null 2>&1 <<< "$org"; then
  fail 'The read-only token cannot access all required organization settings; do not migrate existing credentials'
fi
TF_VAR_billing_email="$(jq -r '.billing_email' <<< "$org")"
TF_VAR_org_id="$(jq -r '.id | tostring' <<< "$org")"
export TF_VAR_billing_email TF_VAR_org_id
unset org
echo "PASS: selected organization settings are readable"

# Use an isolated module and the reviewed provider lock. The lockfile,
# with -lockfile=readonly, selects the version without duplicating the
# production module's potentially changing version constraint.
# Import blocks are evaluated only during plan, with no persisted state,
# output plan, production configuration, or apply.
cp infra/dotgithub/.terraform.lock.hcl "$tmp/.terraform.lock.hcl"
cat > "$tmp/main.tf" <<'EOF'
terraform {
  required_providers {
    github = {
      source = "integrations/github"
    }
  }
}

variable "billing_email" {
  type      = string
  sensitive = true
}

variable "org_id" {
  type = string
}

provider "github" {
  owner = "aletheia-works"
}

resource "github_organization_settings" "probe" {
  billing_email = var.billing_email
  lifecycle {
    ignore_changes  = all
    prevent_destroy = true
  }
}

resource "github_actions_organization_permissions" "probe" {
  enabled_repositories = "all"
  lifecycle {
    ignore_changes  = all
    prevent_destroy = true
  }
}

resource "github_actions_organization_workflow_permissions" "probe" {
  organization_slug = "aletheia-works"
  lifecycle {
    ignore_changes  = all
    prevent_destroy = true
  }
}

import {
  to = github_organization_settings.probe
  id = var.org_id
}

import {
  to = github_actions_organization_permissions.probe
  id = "aletheia-works"
}

import {
  to = github_actions_organization_workflow_permissions.probe
  id = "aletheia-works"
}
EOF

if ! tofu -chdir="$tmp" init -backend=false -lockfile=readonly -input=false > "$tmp/init.log" 2>&1; then
  fail 'Probe provider initialization failed'
fi

result=0
tofu -chdir="$tmp" plan -input=false -detailed-exitcode -no-color > "$tmp/plan.log" 2>&1 || result=$?
if [ "$result" -ne 2 ] || ! grep -Fxq 'Plan: 3 to import, 0 to add, 0 to change, 0 to destroy.' "$tmp/plan.log"; then
  fail 'Probe did not produce the expected import-only plan'
fi
if [ -e "$tmp/terraform.tfstate" ]; then
  fail 'Unexpected state file in the probe; refusing to continue'
fi
echo "PASS: OpenTofu import-only plan (3 imports, 0 changes), no state persisted"
unset TF_VAR_billing_email TF_VAR_org_id GITHUB_TOKEN GH_TOKEN
echo "Partial read-only probe complete. Full infrastructure permissions and apply remain unverified."
