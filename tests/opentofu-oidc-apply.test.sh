#!/usr/bin/env bash
set -euo pipefail
if [[ $# == 0 ]]; then
  bash "$0" dotgithub
  bash "$0" github-org
  exit 0
fi
module="$1"
case "$module" in
  dotgithub) caller=dotgithub ;;
  github-org) caller=org ;;
  *) exit 1 ;;
esac
export TEST_MODULE="$module"
# Real OpenTofu, built-in terraform_data only; no network provider or real API.
root="$(cd "$(dirname "$0")/.." && pwd)"
script="$root/.github/scripts/opentofu-oidc-apply.sh"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/$module" "$tmp/runner"
export PATH="$tmp/bin:$PATH"
export GITHUB_REPOSITORY=aletheia-works/.github GITHUB_REF=refs/heads/main
export GITHUB_WORKFLOW_REF="aletheia-works/.github/.github/workflows/$caller-terraform-apply.yml@refs/heads/main"
export GITHUB_EVENT_NAME=workflow_dispatch GH_TOKEN=synthetic-provider-token
export RUNNER_TEMP="$tmp/runner" REQUIRE_NO_CHANGES=true CHECKPOINT_DISABLE=1 TF_IN_AUTOMATION=true
TF_STATE_PASSPHRASE="$(printf 'a%.0s' {1..64})"
export TF_STATE_PASSPHRASE
cat > "$tmp/bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[[ "$*" == "api --method GET installation/repositories --paginate --jq .repositories[].full_name" ]] || exit 99
if [[ "${SCOPE_API_FAIL:-false}" == true ]]; then exit 1; fi
if [[ "$TEST_MODULE" == github-org ]]; then
  printf '%s\n' aletheia-works/{vivarium,paludarium,formicarium,coi-serviceworker,.github}
else
  echo aletheia-works/.github
fi
if [[ "${BROAD_SCOPE:-false}" == true ]]; then echo aletheia-works/other; fi
EOF
chmod +x "$tmp/bin/gh"
cd "$tmp/$module"
cat > main.tf <<'EOF'
variable "github_owner" {
  type = string
}
resource "terraform_data" "fixture" {
  input = var.github_owner
}
EOF
if [[ "$module" == github-org ]]; then
  cat >> main.tf <<'EOF'
variable "maintainer_repositories" {
  type = list(string)
  default = [".github", "coi-serviceworker", "formicarium", "paludarium", "vivarium"]
}
EOF
fi
fixture_encryption="$(cat <<EOF
key_provider "pbkdf2" "state" {
  passphrase = "${TF_STATE_PASSPHRASE}"
}
method "aes_gcm" "state" {
  keys = key_provider.pbkdf2.state
}
state {
  method = method.aes_gcm.state
}
EOF
)"
# Initial synthetic state creation only (no GitHub provider or credentials).
TF_ENCRYPTION="$fixture_encryption" tofu init -input=false -no-color >/dev/null
TF_ENCRYPTION="$fixture_encryption" tofu apply -auto-approve -input=false -no-color -var=github_owner=aletheia-works >/dev/null
jq -e '.encrypted_data and .encryption_version' terraform.tfstate >/dev/null

expect_fail() {
  if "$@" > "$tmp/rejected.log" 2>&1; then
    echo 'FAIL: unexpectedly accepted invalid Apply fixture'
    exit 1
  fi
}
expect_fail env GITHUB_REF=refs/heads/other bash "$script" prepare
if [[ "$module" == github-org ]]; then
  expect_fail env GITHUB_WORKFLOW_REF=aletheia-works/.github/.github/workflows/dotgithub-terraform-apply.yml@refs/heads/main bash "$script" prepare
  expect_fail env TEST_MODULE=dotgithub bash "$script" prepare
else
  expect_fail env GITHUB_WORKFLOW_REF=aletheia-works/.github/.github/workflows/org-terraform-apply.yml@refs/heads/main bash "$script" prepare
fi
expect_fail env GITHUB_EVENT_NAME=pull_request_target bash "$script" prepare
expect_fail env BROAD_SCOPE=true bash "$script" prepare
expect_fail env TF_STATE_PASSPHRASE=invalid bash "$script" prepare
expect_fail bash "$script" apply
[[ ! -e "$RUNNER_TEMP/${module}-oidc-apply" ]]
cp terraform.tfstate "$tmp/encrypted"
printf '{"version":4,"resources":[]}' > terraform.tfstate
expect_fail bash "$script" prepare
mv "$tmp/encrypted" terraform.tfstate
echo 'PASS: rejected untrusted target, broad token, invalid key, missing plan and plaintext state'

if [[ "$module" == github-org ]]; then
  cp terraform.tfstate "$tmp/before-scope"
  expect_fail env REQUIRE_NO_CHANGES=false TF_VAR_maintainer_repositories='["outside-scope"]' bash "$script" prepare
  grep -Fq 'Organization Plan repository scope could not be verified' "$tmp/rejected.log"
  cmp terraform.tfstate "$tmp/before-scope"
  rm -rf -- "$RUNNER_TEMP/${module}-oidc-apply"
  echo 'PASS: effective out-of-scope repository rejected before mutation'
fi

bash "$script" prepare
jq -e '.encrypted_data and .encryption_version' "$RUNNER_TEMP/${module}-oidc-apply/plan" >/dev/null
SCOPE_API_FAIL=true bash "$script" apply
jq -e '.encrypted_data and .encryption_version' terraform.tfstate >/dev/null
rm -rf -- "$RUNNER_TEMP/${module}-oidc-apply"
echo 'PASS: real encrypted no-change Plan and Apply'

# Drift must stop a pilot before the workflow can create a pending marker.
printf '%s\n' 'resource "terraform_data" "second" { input = "synthetic" }' >> main.tf
cp terraform.tfstate "$tmp/before-drift"
expect_fail bash "$script" prepare
grep -Fq 'Initial OIDC Apply requires a no-change Plan' "$tmp/rejected.log"
cmp terraform.tfstate "$tmp/before-drift"
rm -rf -- "$RUNNER_TEMP/${module}-oidc-apply"
echo 'PASS: changed Plan rejected without mutating synthetic state'

# Normal mode can apply the exact saved Plan once explicitly enabled.
REQUIRE_NO_CHANGES=false bash "$script" prepare
bash "$script" apply
TF_ENCRYPTION="$fixture_encryption" tofu show -json terraform.tfstate | jq -e '[.values.root_module.resources[].address] | sort == ["terraform_data.fixture","terraform_data.second"]' >/dev/null
jq -e '.encrypted_data and .encryption_version' terraform.tfstate >/dev/null
echo 'PASS: real encrypted changed Plan and Apply in normal mode'

# A real synthetic failed provisioner is summarized without raw details.
rm -rf -- "$RUNNER_TEMP/${module}-oidc-apply"
cat >> main.tf <<'EOF'
resource "terraform_data" "failure" {
  provisioner "local-exec" {
    command = "echo SYNTHETIC_PRIVATE_DIAGNOSTIC && exit 17"
  }
}
EOF
REQUIRE_NO_CHANGES=false bash "$script" prepare
expect_fail bash "$script" apply
grep -Fq 'Apply diagnostics (exit 1):' "$tmp/rejected.log"
grep -Fq '"classes":["provisioner"]' "$tmp/rejected.log"
grep -Fq '"failed_actions":{"create":1}' "$tmp/rejected.log"
if grep -Fq 'SYNTHETIC_PRIVATE_DIAGNOSTIC' "$tmp/rejected.log"; then
  echo 'FAIL: leaked raw failure diagnostic'
  exit 1
fi
jq -e '.encrypted_data and .encryption_version' terraform.tfstate >/dev/null
echo 'PASS: real failed Apply is classified without exposing private diagnostics'
