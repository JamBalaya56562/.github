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

## GitHub state backups

Both existing state backup callers renew their own recorded encrypted
state using OIDC, without a PAT. Each needs its own federation policy
in this repository, branch `main`, and only `schedule`,
`workflow_dispatch` and `workflow_run`:

| Caller workflow | State artifact | Repository variable |
|---|---|---|
| `org-terraform-state-backup.yml` | `terraform-state` | `LATEST_APPLY_RUN_ID` |
| `dotgithub-terraform-state-backup.yml` | `terraform-state-dotgithub` | `LATEST_APPLY_RUN_ID_DOTGITHUB` |

Register the dotgithub policy before merging the migration. The
organization policy already covers the three events.

The weekly and manually dispatched backups run on main. A post-apply
backup runs only after a successful push or manually dispatched Apply
on main from this repository and the exact corresponding Apply
workflow. The shared job independently checks that provenance,
the trusted caller and its fixed state target before minting a token.
The event payload is not used as the state source: the live repository
pointer remains authoritative. The two callers cannot select each
other's artifact or pointer.

The backup uses the same module concurrency, encrypted artifact
validation, 90-day renewal and pointer re-check as the former PAT job.
The automatic repository token copies the encrypted artifact; a
short-lived App token restricted to `.github` Variables write reads
and advances the pointer. It does not decrypt state or run OpenTofu,
and leaves the pending apply marker unchanged. The App token is
revoked at the end of the job.

Disabling and draining each existing caller during recovery stops
all its backup modes. Follow the corresponding module's existing
recovery instructions before any manual pointer edits.

The released PAT reusable workflow retains its original permission
cap and interface for other callers that have not yet migrated.
Neither local backup has a PAT fallback; retain the existing PAT
until its remaining consumers are verified and migrated.

## Recorded state Plan verification

The existing main-only, manually dispatched OpenTofu workflow has
`plan-github-org` and `plan-dotgithub` operations. These use the
recorded encrypted production state in an isolated runner directory
and the reviewed main configuration, with no Apply or state upload.
They do not execute an unreviewed pull request's configuration.

A separate Variables read-only token resolves the exact live state
pointer, rejects an unresolved apply, and rechecks the pointer and
marker after the Plan. A concurrent backup may renew the pointer without
changing the encrypted state. In that case the verification fails closed
and must be repeated after state writers finish. The diagnostic Plan
deliberately does not share the Apply/backup concurrency group: GitHub
Actions can cancel an already-pending job in that group, and a read-only
diagnostic must never displace a state writer.

The provider token is scoped to the repositories
managed by the selected module. Organization Administration write is
necessary for the organization Actions policy GET; repository
Administration write is necessary for the dotgithub ruleset GET.
Other permissions are explicitly limited to the reads required.
No token is used to mutate resources in these operations.

The state passphrase is scoped to the Plan step. The script refuses
plaintext state, initializes with the committed provider lock, keeps the
local plan and diagnostics in temporary storage, reports only action
counts and cleans up. It never prints plan contents or uploads state
or plan files. The tokens are revoked on normal completion or failure.

This verifies the real Plan against main, not write capability or an
unreviewed pull request. The existing PAT workflows remain in place
until the production Plan and Apply trust boundaries are migrated.

## Dotgithub Apply migration

The local-only `terraform-apply-oidc.yml` reusable accepts only the
dotgithub and organization Apply callers on main, with a push or manual
dispatch. Each uses its own existing state concurrency group and
recovery freeze.

Each caller must have its own exact main federation policy and retain the
`production` environment. The dotgithub provider token has explicit
repository-only permissions. The organization provider token additionally
has organization Administration write, Members write and custom
organization roles read permissions; these organization grants are not
limited by the five-repository token scope. Each caller uses a separate
Variables write token to manage its own pending marker and state pointer.
Neither token uses a PAT.

The initial no-change Apply was verified on December 31, 2026:
[Apply run](https://github.com/aletheia-works/.github/actions/runs/52947207157)
and its [automatic backup](https://github.com/aletheia-works/.github/actions/runs/52947537096)
both succeeded, with identical encrypted state bytes. The dotgithub caller
now uses `require_no_changes: false` for reviewed configuration changes
on main. The first normal-mode [Apply](https://github.com/aletheia-works/.github/actions/runs/52979878990)
and its [automatic backup](https://github.com/aletheia-works/.github/actions/runs/52980211171)
succeeded with no changes and matching encrypted state bytes.
The organization module uses a fixed caller, state target and
five-repository scope. Its initial no-change OIDC [Apply](https://github.com/aletheia-works/.github/actions/runs/53046302134)
and [automatic backup](https://github.com/aletheia-works/.github/actions/runs/53046397115)
both succeeded, with identical encrypted state bytes. The same merge also
successfully ran the dotgithub Apply and backup. The organization caller
now uses `require_no_changes: false` for reviewed configuration changes
on main. The reusable defaults to the initial no-change gate unless
explicitly overridden. The workflow applies the exact encrypted saved
Plan, with state pointer and pending-marker guards unchanged.

The workflow retains encrypted partial state and the pending marker when an
Apply fails or is interrupted. It never advances the pointer until a
successful Apply and encrypted artifact upload, and it checks ownership
before clearing the marker. It refuses a missing or unreadable live pointer.
Plan and raw diagnostics stay on the ephemeral runner and are deleted;
only the encrypted state can be uploaded. The raw Apply JSON output stays
private; only counts, heuristic error classes and allowlisted resource types/actions
are published in logs. Both pre-mint and pre-marker checks require current
main to have the same Apply inputs, including the entire module tree and
caller/reusable/scripts. Unrelated changes are permitted; a changed or
unverifiable input fails closed. Apply reruns only inspect the pending
marker with a read-only token and report unresolved or unverifiable
recovery; they cannot apply changes. Use a fresh current-main run after
verifying state.
Apply trigger paths are covered by the PR Plan.
Legacy consumer workflows remain unchanged. The local module recovery
procedures are documented in their respective READMEs.

The provider scope is checked during Plan, before the pending marker is
created. Token revocation is retried; if the Variables token cannot be
confirmed revoked after successful state publication and marker clearance,
the cleanup step reports an explicit warning and failure outcome without
preventing the successful Apply from triggering its backup. The token has
a short lifetime. Review such a warning rather than assuming revocation
succeeded.
