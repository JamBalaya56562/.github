#!/usr/bin/env bash
set -euo pipefail
# This experiment never calls a mutation API, imports persistently,
# downloads a state artifact, or runs apply. No private API response or
# plan output may be printed in this public repository.
export TF_IN_AUTOMATION=true TF_LOG=OFF
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

check() {
  local label="$1" endpoint="$2"
  if gh api --method GET "$endpoint" --silent 2>/dev/null; then
    printf 'PASS: %s\n' "$label"
  else
    printf 'FAIL: %s\n' "$label"
    return 1
  fi
}

# Confirm that the GitHub App token is restricted to this repo.
gh api --method GET installation/repositories --paginate \
  --jq '.repositories[].full_name' > "$tmp/repos"
if [ "$(cat "$tmp/repos")" != "aletheia-works/.github" ]; then
  echo "::error::Unexpected installation repository scope."
  exit 1
fi
echo "PASS: repository scope is .github only"

check 'organization Actions permissions' 'orgs/aletheia-works/actions/permissions'
check 'organization default workflow permissions' 'orgs/aletheia-works/actions/permissions/workflow'
check 'organization teams' 'orgs/aletheia-works/teams?per_page=1'
check 'organization roles' 'orgs/aletheia-works/organization-roles'
check 'repository settings' 'repos/aletheia-works/.github'
check 'repository rulesets' 'repos/aletheia-works/.github/rulesets'

# These GET endpoints are documented as requiring org Administration
# write. Do not expand the token just to make the probe green.
if gh api --method GET orgs/aletheia-works/actions/policies --silent 2>/dev/null; then
  echo "PASS: Actions event policies read"
else
  echo "::warning::Actions event policies read is not available with this token. Full infrastructure read/apply remains unverified."
fi

# Check that the response includes fields needed by the provider; do not
# print private billing or organization member information.
org="$(gh api --method GET orgs/aletheia-works 2>/dev/null)"
if ! jq -e '(.billing_email | type == "string" and length > 0) and (.default_repository_permission | type == "string") and (.id | type == "number")' >/dev/null <<< "$org"; then
  echo "::error::The read-only token cannot access all required organization settings. Do not migrate existing credentials."
  exit 1
fi
TF_VAR_billing_email="$(jq -r '.billing_email' <<< "$org")"
TF_VAR_org_id="$(jq -r '.id | tostring' <<< "$org")"
export TF_VAR_billing_email TF_VAR_org_id
unset org
echo "PASS: organization settings readable"

# Use an isolated module and the reviewed provider lock. Import blocks
# are evaluated only during plan, with no persisted state, output plan,
# production configuration, or apply.
cp infra/dotgithub/.terraform.lock.hcl "$tmp/.terraform.lock.hcl"
cat > "$tmp/main.tf" <<'EOF'
terraform {
  required_providers {
    github = {
      source  = "integrations/github"
      version = "~> 6.12"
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
  echo "::error::Probe provider initialization failed (raw output withheld)."
  exit 1
fi

result=0
tofu -chdir="$tmp" plan -input=false -detailed-exitcode -no-color > "$tmp/plan.log" 2>&1 || result=$?
if [ "$result" -ne 2 ] || ! grep -Fxq 'Plan: 3 to import, 0 to add, 0 to change, 0 to destroy.' "$tmp/plan.log"; then
  echo "::error::Probe did not produce the expected import-only plan (raw output withheld)."
  exit 1
fi
if [ -e "$tmp/terraform.tfstate" ]; then
  echo "::error::Unexpected state file in the probe; refusing to continue."
  exit 1
fi
echo "PASS: OpenTofu import-only plan (3 imports, 0 changes), no state persisted"
unset TF_VAR_billing_email TF_VAR_org_id GITHUB_TOKEN GH_TOKEN
echo "Read-only probe complete. No live state accessed or changes applied."
