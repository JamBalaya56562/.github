#!/usr/bin/env bash
set -euo pipefail
script="$(pwd)/.github/scripts/opentofu-oidc-live-plan.sh"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/infra/github-org" "$tmp/infra/dotgithub"
cd "$tmp"
cat > bin/gh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[[ "$*" == "api --method GET installation/repositories --paginate --jq .repositories[].full_name" ]]
printf '%s\n' aletheia-works/.github
if [[ "$PLAN_OPERATION" == plan-github-org ]]; then
  printf '%s\n' aletheia-works/coi-serviceworker aletheia-works/formicarium aletheia-works/paludarium aletheia-works/vivarium
fi
if [[ "${SCENARIO:-}" == broad ]]; then printf '%s\n' unrelated/other; fi
EOF
cat > bin/tofu <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[[ -n "$GITHUB_TOKEN" && -n "$TF_ENCRYPTION" && -f terraform.tfstate ]]
case "$1" in
  init)
    [[ "$*" == *-lockfile=readonly* ]]
    if [[ "${SCENARIO:-}" == init-failure ]]; then echo PRIVATE_DIAGNOSTIC; exit 1; fi
    ;;
  plan)
    [[ "$*" == *-detailed-exitcode* ]]
    if [[ "${SCENARIO:-}" == plan-failure ]]; then echo PRIVATE_DIAGNOSTIC; exit 1; fi
    if [[ "${SCENARIO:-}" == drift || "${SCENARIO:-}" == forget ]]; then exit 2; fi
    ;;
  show)
    if [[ "${SCENARIO:-}" == drift ]]; then
      printf '%s\n' '{"resource_changes":[{"type":"github_repository","name":"one","address":"github_repository.one[\"PRIVATE_INDEX\"]","change":{"actions":["create","delete"],"before":"PRIVATE_VALUE"}},{"type":"restapi_object","name":"policy","change":{"actions":["update"]}}]}'
    elif [[ "${SCENARIO:-}" == forget ]]; then
      printf '%s\n' '{"resource_changes":[{"type":"github_repository","name":"one","change":{"actions":["forget"],"before":"PRIVATE_VALUE"}}]}'
    else
      printf '%s\n' '{"resource_changes":[{"type":"github_repository","name":"one","change":{"actions":["no-op"],"before":"PRIVATE_VALUE"}}]}'
    fi
    ;;
  *) exit 99 ;;
esac
EOF
chmod +x bin/gh bin/tofu
export PATH="$tmp/bin:$PATH" GH_TOKEN=fixture-token
TF_STATE_PASSPHRASE="$(printf 'a%.0s' {1..64})"
export TF_STATE_PASSPHRASE
export STATE_FILE="$tmp/state.json"
export GITHUB_OUTPUT="$tmp/outputs"
printf '%s\n' '{"encryption_version":"v1","encrypted_data":"synthetic","meta":{}}' > "$STATE_FILE"
for PLAN_OPERATION in plan-github-org plan-dotgithub; do
  export PLAN_OPERATION
  if [[ "$PLAN_OPERATION" == plan-github-org ]]; then export MODULE_DIR=infra/github-org; else export MODULE_DIR=infra/dotgithub; fi
  for SCENARIO in success drift forget; do
    export SCENARIO
    : > "$GITHUB_OUTPUT"
    output="$(bash "$script")"
    grep -q 'PASS: Plan completed' <<< "$output"
    if grep -q 'PRIVATE_VALUE\|PRIVATE_DIAGNOSTIC\|fixture-token' <<< "$output"; then exit 1; fi
    if [[ "$SCENARIO" == drift ]]; then
      grep -q 'create+delete=1, update=1' <<< "$output"
      [[ "$(cat "$GITHUB_OUTPUT")" == $'exit_code=2\ncounts=create+delete=1, update=1\ndetails=github_repository.one create+delete=1; restapi_object.policy update=1' ]]
    elif [[ "$SCENARIO" == forget ]]; then
      [[ "$(cat "$GITHUB_OUTPUT")" == $'exit_code=2\ncounts=forget=1\ndetails=github_repository.one forget=1' ]]
    else
      [[ "$(cat "$GITHUB_OUTPUT")" == $'exit_code=0\ncounts=no-op=1\ndetails=' ]]
    fi
    echo "PASS: $PLAN_OPERATION $SCENARIO"
  done
  for SCENARIO in broad init-failure plan-failure; do
    export SCENARIO
    : > "$GITHUB_OUTPUT"
    if output="$(bash "$script" 2>&1)"; then echo "Unexpected success: $SCENARIO"; exit 1; fi
    if grep -q 'PRIVATE_DIAGNOSTIC\|PRIVATE_VALUE\|fixture-token' <<< "$output"; then exit 1; fi
    [[ ! -s "$GITHUB_OUTPUT" ]]
    echo "PASS: $PLAN_OPERATION rejects $SCENARIO"
  done
done
export SCENARIO=success
printf '%s\n' '{"version":4,"resources":[]}' > "$STATE_FILE"
if bash "$script" >/dev/null 2>&1; then echo 'Unexpected plaintext success'; exit 1; fi
echo 'PASS: plaintext rejected'
