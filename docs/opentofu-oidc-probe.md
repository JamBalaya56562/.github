# OpenTofu GitHub App OIDC probe

The initial **read-only experiment** is not a migration of existing state or
credentials. It never runs apply, writes an organization resource,
downloads a production artifact, or publishes plan contents.

## Setup after merging

Use the existing private `aletheia-works-bot` GitHub App. Keep its current
bot permissions. Before any expansion, retire its legacy private key and
review the exact new grants. The isolated probe requests:

- Organization Administration: write (required even for the Actions event-policy GET)
- Organization Members: read
- Custom organization roles: read (not Custom repository roles)
- Repository Administration: write (required to read ruleset bypass actors)
- Repository Actions: read
- Metadata: read (automatic)

The token's repository permissions are limited to `.github`.
Organization Administration write applies to the entire organization,
not just that repository. The script needs these write-level permissions
for specific reads; it never calls a mutation endpoint or apply.

Before granting additional App permissions, audit every existing
federation policy and token-creation step across coi-serviceworker,
Formicarium, Paludarium and Vivarium. Keep policies restricted to trusted
main-branch entrypoints and their required events. Require explicit,
minimal `permission-*` inputs on every token request, and never execute
unreviewed PR code in a job with OIDC access. Treat incoming artifacts
as untrusted data and review the actions and dependencies in those jobs.
A token request without permission inputs may inherit the installation's
full permissions. Explicit inputs narrow the tokens issued by current
code, but they do not prevent any trusted workflow from requesting the
new App grants. The shared App therefore has a larger potential blast
radius after a grant expansion; re-audit these entrypoints before
approving any new grant.

Register one new workload federation policy for this exact repository,
workflow `.github/workflows/opentofu.yml`, branch `main`, event
`workflow_dispatch`. Use the existing non-secret `BOT_CLIENT_ID`
organization variable. This entrypoint is intended to be retained for the
future trusted infrastructure operations, not an additional experimental
policy. The default operation remains the isolated read probe.

Before dispatch, configure the `opentofu-oidc-probe` environment with
main-only deployment branches and an owner reviewer. Do not dispatch until
the reviewed permissions and policy are in place. No App private key or
PAT is required.

- [GitHub App workload federation](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/workload-federation-in-github-apps)
- [Deployment environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
- [Organization roles API permission](https://docs.github.com/en/rest/orgs/organization-roles#get-all-organization-roles-for-an-organization)

The probe verifies the installation repository scope, attempts selected
organization and repository reads, inspects selected managed fields,
and runs an isolated import-only plan for the organization settings,
Actions permissions and default workflow permissions. It uses the
reviewed provider lock from `infra/dotgithub` with read-only
initialization; no separate version constraint is maintained.

Probe diagnostics contain fixed labels and summaries, never raw GitHub
responses, CLI errors or plan output. Temporary files are removed.
This does not use the production state key.

## Limits and next step

The Actions event-policy list GET API requires organization
Administration **write**, and reading ruleset bypass actors requires
repository Administration write. An integration-permission denial,
missing managed fields, network or rate-limit failure fails the probe.
The probe only displays validated numeric HTTP status and fixed
diagnostics. Workflow-run listing is also checked without printing its contents. Repository Variables permissions are documented for GitHub App installation tokens, but the currently pinned token-creation action has no corresponding input. State-pointer variable access requires a separate explicitly scoped verification using the supported API before any production migration.

A completed probe establishes only the selected read capability and the
three-resource isolated import plan, not production state or apply support.

The probe does not test all managed resources, including organization
memberships and role assignments, team memberships and team repository
grants, repository security-update settings, issue labels and individual
Actions event policies. The three-resource import plan is not a plan for
either production module.

- [Actions policies API permission reference](https://docs.github.com/en/rest/actions/policies)
- [Repository ruleset API permission reference](https://docs.github.com/en/rest/repos/rules#get-a-repository-ruleset)

Verify actual token capabilities and separately review any broader
permissions and the exact production workflow trust policy before replacing
the existing token. Grant only the reviewed permissions required by the managed resources and their documented read APIs. Keep the existing encrypted state and credentials unchanged.

## Regression tests

Run `bash tests/opentofu-oidc-probe.test.sh` with Bash, Mike Farah yq v4
and jq 1.6 or later. The test workflow uses fake GitHub CLI and OpenTofu
executables, not real credentials or state. It parses the path-label
configuration with yq and verifies the literal CI script glob using jq,
including mixed rules, narrower and malformed fixtures.

## Isolated repository variables probe

The proved read-only probe does not establish access to the state pointer
and pending-apply repository variables. The manual `variables-probe`
operation requests an installation token for `.github` alone with
`actions_variables: write` via the [documented OIDC REST exchange](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/workload-federation-in-github-apps#using-the-rest-api-directly).
The Variables API supports installation tokens. The permission key
`actions_variables` is corroborated by public GitHub App API metadata
and [GitHub's fine-grained permission table](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens).
The official token-creation action and documented access-token request
schema do not currently list a Variables input/property. This operation
tests scoped issuance and fails closed if the requested grant is rejected,
missing or broader than intended. It never requests an unrestricted token.

An owner must approve Repository Variables read and write for the existing
App installation before executing this operation. The probe creates one
unique disposable variable, reads it, updates it and reads it again.
It does not read or modify actual state pointers, pending markers,
state artifacts or production credentials. The separate always-run
cleanup checks a per-run random ownership marker before deletion,
including after an ambiguous create response, and revokes the token
even if cleanup fails. Force-cancellation or runner loss can prevent
cleanup; inspect only the named disposable variable and compare its value with
the non-secret ownership marker logged before creation before any manual
removal. The token expires automatically.

## Manual state backup pilot

After the isolated Variables probe succeeds, register a separate policy
for the existing Org Terraform State Backup workflow:
`.github/workflows/org-terraform-state-backup.yml`, branch `main`,
event `workflow_dispatch`. Its optional `use_oidc` input selects the
local OIDC-only job instead of the legacy PAT job. The default and
scheduled paths are unchanged. Post-apply backup uses the legacy PAT
only after a successful push or manually dispatched Apply on the
main branch of this repository.

This is a real state backup operation, not a read-only experiment.
Run only after reviewing the current recorded organization state.
The OIDC job uses the same module concurrency, encrypted artifact
validation, 90-day renewal and pointer re-check as the existing
PAT job. The automatic repository token copies the encrypted
artifact; a short-lived App token restricted to `.github` Variables
write reads and advances the pointer. It does not decrypt state or
run OpenTofu, and leaves the pending apply marker unchanged.
The App token is revoked at the end of the job.

Both authentication modes are triggered by the same existing caller
and use the same concurrency group. Disabling and draining that
caller during recovery therefore stops both modes. Follow the module's
existing recovery instructions before any manual pointer edits.

The OIDC job rejects other entrypoints, events, branches and state
targets. It cannot receive a legacy PAT. The released reusable
backup workflow retains its existing permission cap and interface;
the local OIDC path requests only its explicitly required permissions.

Before dispatching, check that the current artifact exists and avoid
manual pointer edits while any apply or backup is queued or running.
Verify the newly uploaded encrypted artifact and pointer after the
run. Do not delete the previous artifact or the existing PAT during
this pilot. The dotgithub and other callers remain on their existing
path until the organization backup is verified.
