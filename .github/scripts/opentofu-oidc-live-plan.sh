#!/usr/bin/env bash
set -euo pipefail
# Operate only on trusted main or an authorized owner-signed configuration and an encrypted copy of
# the recorded state. Never print raw plan/state/provider diagnostics.
export TF_IN_AUTOMATION=true TF_LOG=OFF
fail() { printf '::error::%s (raw response withheld).\n' "$1"; exit 1; }

case "${PLAN_OPERATION:-}" in
  plan-github-org)
    expected_dir=infra/github-org
    expected_repos="$(printf '%s\n' aletheia-works/.github aletheia-works/coi-serviceworker aletheia-works/formicarium aletheia-works/paludarium aletheia-works/vivarium | sort)"
    ;;
  plan-dotgithub)
    expected_dir=infra/dotgithub
    expected_repos=aletheia-works/.github
    ;;
  *) fail 'Unknown Plan operation' ;;
esac
[[ "${MODULE_DIR:-}" == "$expected_dir" && -n "${GH_TOKEN:-}" ]] || fail 'Unexpected module or missing token'
[[ "${TF_STATE_PASSPHRASE:-}" =~ ^[0-9a-f]{64}$ ]] || fail 'Missing or invalid state passphrase'
[[ -f "${STATE_FILE:-}" && ! -L "$STATE_FILE" ]] || fail 'Encrypted state file missing'
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
if ! gh api --method GET installation/repositories --paginate --jq '.repositories[].full_name' > "$tmp/repos" 2>/dev/null; then
  fail 'Could not verify Plan token repository scope'
fi
[[ "$(sort "$tmp/repos")" == "$expected_repos" ]] || fail 'Unexpected Plan token repository scope'
echo 'PASS: exact Plan token repository scope'
if ! jq -es '
  length == 1 and (.[0] | type == "object" and
    (.encryption_version | type == "string" and length > 0) and
    (.encrypted_data | type == "string" and length > 0) and
    (.meta | type == "object") and
    ((has("version") or has("resources") or has("outputs")) | not))
' "$STATE_FILE" >/dev/null 2>&1; then
  fail 'Expected encrypted recorded state'
fi
mkdir "$tmp/module"
cp -R "$MODULE_DIR/." "$tmp/module/"
[[ ! -e "$tmp/module/terraform.tfstate" ]] || fail 'Unexpected checked-in state'
cp "$STATE_FILE" "$tmp/module/terraform.tfstate"
export GITHUB_TOKEN="$GH_TOKEN" REST_API_BEARER="$GH_TOKEN"
# Encryption uses the same key/provider identifiers as the production
# workflow but deliberately has no unencrypted fallback.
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
EOF
)"
export TF_ENCRYPTION
unset TF_STATE_PASSPHRASE
cd "$tmp/module"
if ! tofu init -input=false -lockfile=readonly -no-color > "$tmp/init.log" 2>&1; then
  fail 'OpenTofu initialization failed'
fi
echo 'PASS: production module initialized with its locked providers'
code=0
tofu plan -input=false -no-color -detailed-exitcode -out="$tmp/plan" -var=github_owner=aletheia-works > "$tmp/plan.log" 2>&1 || code=$?
if [[ "$code" != 0 && "$code" != 2 ]]; then
  fail 'OpenTofu Plan failed'
fi
if ! tofu show -json "$tmp/plan" > "$tmp/plan.json" 2>/dev/null; then
  fail 'Could not inspect plan action counts'
fi
# Report counts only; plans can contain sensitive values even without outputs.
if ! jq -er '
  [.resource_changes[]?.change.actions] |
  group_by(.) | map({action: (.[0] | join("+")), count: length}) |
  if all(.[]; (.action | test("^(no-op|read|create|update|delete|forget|create\\+delete|delete\\+create|create\\+forget|forget\\+create)$")) and (.count | type == "number"))
  then map("\(.action)=\(.count)") | join(", ") else error("unexpected action") end
' "$tmp/plan.json" > "$tmp/counts" 2>/dev/null; then
  fail 'Unexpected plan action data'
fi
printf 'PASS: Plan completed (exit %s); action counts: %s\n' "$code" "$(cat "$tmp/counts")"

# Only static resource declaration labels and actions are public. Never
# extract address, index, previous_address, ID, attributes or values.
if ! jq -er '
  [.resource_changes[]? |
    select(.change.actions != ["no-op"] or .change.importing != null) |
    {label: (if (.mode == "data") then "data." else "" end) + .type + "." + .name,
     action: (if .change.importing != null then "import+" else "" end) + (.change.actions | join("+"))}] |
  if all(.[]; (.label | test("\\A(data\\.)?[A-Za-z_][A-Za-z0-9_-]*\\.[A-Za-z_][A-Za-z0-9_-]*\\z")))
  then group_by([.label, .action]) | map("\(.[0].label) \(.[0].action)=\(length)") | join("; ")
  else error("unexpected declaration label") end
' "$tmp/plan.json" > "$tmp/details" 2>/dev/null; then
  fail 'Unexpected plan declaration data'
fi
# Outputs contain only validated counts, declaration labels and exit code.
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  printf 'exit_code=%s\ncounts=%s\ndetails=%s\n' "$code" "$(cat "$tmp/counts")" "$(cat "$tmp/details")" >> "$GITHUB_OUTPUT"
fi
