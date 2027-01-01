# `infra/github-org/` — Org settings as code

OpenTofu configuration that manages the **organization-level** settings of
`aletheia-works` declaratively.

For per-repository settings (labels, branch protection, milestones) see each
repo's own `infra/github/` — e.g.
[vivarium/infra/github/](https://github.com/aletheia-works/vivarium/tree/main/infra/github).

## Managed resources

All resources live in `main.tf`; the module is small enough that
splitting by resource type costs more in navigation than it saves.

| Resource | Notes |
|---|---|
| `github_organization_settings` | Profile, member permissions, Pages, Projects, security defaults |
| `github_actions_organization_permissions` | Allowed-actions policy and SHA-pinning enforcement |
| `github_actions_organization_workflow_permissions` | Default `GITHUB_TOKEN` scope and PR-review-approval block |
| `github_membership` (admin role) | Org owners (`for_each` over `var.org_owners`) |
| `github_team` + `github_organization_role_team` (`security_managers`) | `security-managers` team bound to the predefined `security_manager` org role |
| `github_team_membership` (`security_managers`) | Members of the security-managers team |
| `github_team` + `github_team_membership` + `github_team_repository` (`maintainers`) | `maintainers` team that CODEOWNERS files name; write access to each repository in `var.maintainer_repositories` |
| `restapi_object.actions_policy` | Org Actions policies allowing `pull_request_target` for the listed workflows in `var.pull_request_target_repositories` (GitHub blocks it in public repos by default from 2026-12-02). Managed via `Mastercard/restapi` until `integrations/github` gains a native resource. The token needs organization Administration write access. |

A short list of org attributes that the provider does **not** cover yet
(2FA enforcement, several Repo-policy toggles, Organization Rulesets,
Custom repository roles) is documented in the trailing comment block
of `main.tf` — those are managed via the GitHub UI until the provider
catches up.

## CI workflows

Shared Plan and legacy Apply logic lives in `.github/workflows/terraform-plan.yml`
and `.github/workflows/terraform-apply.yml`. Each consumer repo calls these
reusable workflows through a thin wrapper. Only this repository's two
local Apply callers use `terraform-apply-oidc.yml`.

| File | Purpose |
|---|---|
| `.github/workflows/opentofu-validate.yml` | Credential-free formatting and validation for both local modules |
| `.github/workflows/terraform-plan.yml` | Reusable — `tofu plan` + PR comment |
| `.github/workflows/terraform-apply.yml` | Reusable PAT-based Apply for consumer repositories |
| `.github/workflows/terraform-apply-oidc.yml` | Local-only reusable OIDC Apply + auto-filed failure issue |
| `.github/workflows/terraform-autofix.yml` | Reusable — `tofu fmt -recursive` and pushes fixes back to the PR branch, for a PR from the calling repo or by someone with write access to it |
| `.github/workflows/opentofu-plan.yml` | Local OIDC Plan + sanitized PR comments for both modules |
| `.github/workflows/org-terraform-apply.yml` | Thin caller for this repo's `infra/github-org/` |
| `.github/workflows/org-terraform-autofix.yml` | Thin caller — runs `terraform-autofix` against `infra/github-org/` |
| `.github/workflows/seed-state.yml` | `workflow_dispatch` — one-off state bootstrap / recovery via `tofu import` |
| `.github/workflows/terraform-state-backup.yml` | Reusable — encrypted state artifact renewal |
| `.github/workflows/org-terraform-state-backup.yml` | Thin caller — weekly and post-apply renewal of this module's recorded encrypted state artifact |

### Why reusable workflows, and does OpenTofu care?

**Short answer:** OpenTofu doesn't care — the reusable workflow just
orchestrates the `tofu` binary — and sharing the workflow logic removes
~300 duplicated lines from every new repo that needs an `infra/` directory.

**Isolation guarantees that matter for state:**

- **State artifact** (`terraform-state`) and **repo variable**
  (`LATEST_APPLY_RUN_ID`) are evaluated in the *caller's* repo context,
  so the org's state and vivarium's state never intersect.
- **Concurrency groups** are scoped to the caller repo, so the org
  repo's runs never serialize behind vivarium's. Within a repo, apply,
  seed-state and backup share the group named after the state artifact
  (`terraform-state`), and the local OIDC Plan runs in the
  `opentofu-local-plan-<PR number>` group. External callers retain
  their own `terraform-state-plan-<PR number>` groups.
- **Secrets** are passed by name: this OIDC Apply uses only
  `TF_STATE_PASSPHRASE`. Consumer repositories still use both secrets for
  Apply. Local Plan also uses only `TF_STATE_PASSPHRASE` with OIDC.
  External Plan and seed workflows still use `TF_TOKEN_GITHUB` and
  `TF_STATE_PASSPHRASE`, and autofix uses only
  `TF_TOKEN_GITHUB`. Legacy callers using
  `secrets: inherit` remain compatible. A same-named secret in the
  apply job's environment takes precedence over repository or
  organization secrets. Reusable workflows resolve secrets in the
  caller repository, not in the shared workflow repository.
- **State encryption**: plan, apply and seed encrypt the state with
  `TF_STATE_PASSPHRASE` (64 hex characters) before it is uploaded, because
  any signed-in user can download the artifacts of a public repository.
  The state lives only in that artifact; if it is lost, import the live
  resources again with `seed-state.yml`.
- **`workflow_run` listeners** (e.g. `terraform-state-backup.yml`) stay
  per-repo because `workflow_run` fires in the repo where the completed
  workflow ran, not in the reusable workflow's home repo.

The only coupling is the shared `.github` repo commit the caller pins —
updating `terraform-plan.yml@main` immediately affects every caller.
Pin to a SHA in production-critical repos if that's undesirable.

## How to run

This module is operated **exclusively from GitHub Actions** — there is
no local `tofu` workflow. Plan/apply runs are triggered by pushes and
PRs through `opentofu-plan.yml` / `org-terraform-apply.yml`, and
state-affecting operations (initial bootstrap, post-failure recovery)
go through the `seed-state.yml` dispatch workflow.

### Routine changes

Edit the `.tf` files on a branch and open a PR. The credential-free
validation workflow checks formatting and configuration on every relevant PR.
Live Plan and its PR comment run automatically only for a current head
signed by the active organization Owner who opened the PR, from their own
fork or this repository. If an autofix or another push changes the head,
the Owner must sign the new head before live Plan runs again.
Local Plans use the `opentofu-local-plan-<PR number>` queue. Each module
reads its own live state pointer, checks for pending Apply, and verifies
the pointer again before publishing. The comment reports sanitized action
counts and changed static resource declarations (without instance keys),
the exact head, state run and producing run attempt. No raw Plan or state
is published. An older run cannot overwrite a newer OIDC result.
Verify that the latest module Plan job succeeded and the comment matches
its head, run and attempt. A dead, failed or cancelled job can leave an
older comment behind; never treat that comment as current evidence.
Dependabot-authored provider bumps receive credential-free validation
only. If a live Plan is needed, open an Owner-signed replacement PR
before allowing the bot PR to merge. Merging to `main` triggers
`tofu apply` automatically. The initial no-change OIDC Apply and its
automatic encrypted backup were verified before enabling normal changes.
The production Environment remains in use without routine manual
approval. The Apply caller permits a changed Plan for reviewed main
configuration, while retaining all state, scope and freshness guards.

Apply computes a fresh Plan on main, so changes made outside OpenTofu
can differ from the reviewed PR Plan. A matching push (including a
README-only change under `infra/github-org/`) or a manual Apply may
reconcile managed live settings back to the configuration. Put changes
to managed settings you intend to keep into the `.tf` files and review
the Plan before the next Apply. If a PR Plan shows unexpected
drift, investigate it before merging.

The organization provider uses a short-lived GitHub App token scoped to
five repositories and explicit organization Administration write, Members
write, custom organization roles read, repository Administration write,
and Actions read permissions. A separate Variables token is confined to
`.github`. Organization permissions themselves remain organization-wide. The saved
Plan is checked to ensure each configured maintainer repository and
each affected team repository is within the verified token scope before
creating the pending marker. Add a repository to both fixed token allowlists
(the shared Apply workflow's organization provider-token `repositories` and the script's expected
scope) before or with its team grant. To remove a repository, first
remove its grant from `maintainer_repositories` while retaining access
in both token allowlists. Verify that Apply and backup succeeded and the
grant was removed; only then narrow both allowlists in a second PR.
The workflow uses the recorded encrypted state, applies only the exact
saved encrypted Plan, and preserves the existing pending marker and
backup concurrency group. Apply reruns never mutate state: inspect the
pending marker, reconcile if necessary, and use a fresh current-main run.

### First-time bootstrap (import existing org)

Before the first import, disable and drain the module's apply and
backup callers using the [recovery procedure](#interrupted-apply) below.
Keep them disabled until all imports and verification are complete.

When the live org pre-existed this module, each org-scoped resource has
to be imported into state once before the first apply. Run
`seed-state.yml` once per resource:

```bash
gh workflow run seed-state.yml --repo aletheia-works/.github \
  -f import_address=github_organization_settings.this \
  -f import_id=aletheia-works

gh workflow run seed-state.yml --repo aletheia-works/.github \
  -f import_address=github_actions_organization_permissions.this \
  -f import_id=aletheia-works

gh workflow run seed-state.yml --repo aletheia-works/.github \
  -f import_address=github_actions_organization_workflow_permissions.this \
  -f import_id=aletheia-works

gh workflow run seed-state.yml --repo aletheia-works/.github \
  -f import_address='github_membership.owners["JamBalaya56562"]' \
  -f import_id=aletheia-works:JamBalaya56562
```

The `security-managers` and `maintainers` teams, their memberships, role
binding and repository access were created from scratch by this module,
so they do not need to be imported on a bootstrap where they do not yet
exist. For a lost-state rebuild, import every existing managed resource,
including those teams, memberships, roles, repository grants and Actions
policies.

Each run uploads the updated state artifact and points
`LATEST_APPLY_RUN_ID` at it, so the next `org-terraform-apply` run
picks up where the previous import left off. Before re-enabling
apply, follow the verification and backup steps below.

### Recovery (apply failed mid-run, state out of sync)

When an apply errors out part-way, some resources may exist live but
be absent from the saved state. Reconcile the pending marker as described
below before dispatching `seed-state.yml` for the missing resources.
Use this module's default seed inputs for each import:
`working_directory=infra/github-org`, `state_artifact_name=terraform-state`,
and `state_run_id_variable=LATEST_APPLY_RUN_ID`. Verify all imports before re-enabling apply.

## State management

State lives only as an encrypted GitHub Actions artifact in this repo
(90-day retention). The backup workflow uploads a new artifact weekly and
after a successful apply, then moves the recorded run-ID variable. The
recorded artifact retains its original expiry if that variable is not
updated. State is not published to Release Assets. A `concurrency` group keyed on the
state artifact name serializes apply / seed-state / backup runs against
this module so the artifact and
the `LATEST_APPLY_RUN_ID` repo variable can never be updated by two runs
at once. Plan only reads the state and runs in its own per-PR group, so
a queued plan can never cancel an apply waiting in that group.

OIDC Apply requires an already recorded encrypted state. Once
`LATEST_APPLY_RUN_ID` is set, plan, apply and seed-state fail if
its artifact cannot be downloaded instead of carrying on with an empty
state. To rebuild a confirmed lost state, dispatch `seed-state.yml` with
`start_from_empty_state=true` and `expected_recovery_source` set to the
exact current value of `LATEST_APPLY_RUN_ID`. Before the first recovery
import, disable and drain the apply and backup callers as described below. After the first import, disable both recovery
inputs and import each remaining live resource in a fresh workflow run.
Verify all imports and follow the verification and backup steps below
before re-enabling apply. Never chain seed and apply in the same run.

### Interrupted apply

An apply creates a repository variable named after its run-ID pointer with
the suffix `_PENDING_APPLY` immediately before mutating resources. It is
cleared only after a successful apply, encrypted state upload, and
pointer publication. Any failed or cancelled Apply after the marker is created retains it
for owner inspection.
An available encrypted partial artifact is retained but does not replace
the recorded pointer. Seed, apply and plan refuse to proceed while the
marker exists. Backup can continue renewing the recorded artifact without
clearing the marker, but does not renew the interrupted run's partial
artifact. That artifact expires after at most 90 days; reconcile before
its expiry. Preserving an encrypted copy in owner-approved restricted
storage with the key managed separately may aid recovery, but the current
workflows cannot restore that copy after the original artifact expires;
using it requires a separately reviewed restore in GitHub Actions.

Before editing either repository variable, an owner must disable both
`org-terraform-apply.yml` and `org-terraform-state-backup.yml` in the Actions
UI, then verify no apply, backup or seed run for this module is running
or queued. Do not dispatch a concurrent seed or make concurrent manual
state edits. GitHub's variable-update API does not provide an atomic
compare-and-swap; disabling and draining both callers is required, not
optional, even if no backup is currently running. Keep them disabled
throughout reconciliation. Coordinate a maintenance window with all
maintainers: freeze all merges to main (including automated merges)
and other changes affecting the module until recovery is complete.
If this cannot be arranged, stop; manual recovery is not isolated
from concurrent changes. If main's configuration prevents recovery,
keep apply and backup disabled and drain their runs, merge only a
separately reviewed corrective PR, then verify from the new main.
Do not allow any main merges during verification.
Both recorded and partial artifacts retain their own expiry while backup
is disabled. Check both deadlines. For an extended pause with no import
or manual state edit underway, an owner may re-enable only backup,
dispatch a fresh backup before the recorded artifact expires, and verify
successful renewal of the correct recorded artifact. Disable and drain
it again before resuming reconciliation. Keep apply disabled. Backup
does not renew the partial artifact.

Inspect the run named in the marker and the live resources. If its
encrypted artifact is usable, verify its provenance and contents privately
before moving the pointer to that artifact. If the apply never mutated
resources, verify that the recorded pointer (or its absence before initial
bootstrap) is still correct. Otherwise reconcile missing state entries
by importing live resources with the seed workflow (use
`working_directory=infra/github-org`, `state_artifact_name=terraform-state`,
and `state_run_id_variable=LATEST_APPLY_RUN_ID`). Seed imports only
addresses not already managed; if a resource was recreated under a new ID
at an address already in state, stop and arrange an explicitly reviewed
state migration in GitHub Actions before importing. Seed cannot remove or
replace a managed address; do not delete an available artifact or force
empty-state recovery as a workaround.

Once the owner has established the correct source in every case, clear
the marker only when ready to run any reviewed recovery imports or, if
no imports are needed, the verification plan. Keep apply and backup
disabled; never clear the marker merely to retry an uncertain run. If any
recovery import fails, stop and reconcile again before continuing.

After recovery, the active organization Owner must open a temporary
verification PR from current main with an Owner-signed head and a
documentation-only change under this module's directory (leave the
OpenTofu configuration unchanged). Review the resulting Actions Plan's
sanitized declaration labels and action counts for expected remaining
changes. If the exact instances or changed attributes cannot be verified
by private inspection of live GitHub settings, stop: arrange a separately
reviewed confidential recovery check before re-enabling Apply.
Record the complete planned head shown in its PR plan comment. Before
closing the temporary PR, check that it matches the current head using
`gh pr view <PR> --json headRefOid --jq .headRefOid`. In a git checkout
with origin pointing to this repository, run `git fetch origin main:refs/remotes/origin/main` and
`git fetch origin refs/pull/<PR>/head`, and confirm
`git rev-parse FETCH_HEAD` matches the planned head. Record
`git merge-base origin/main FETCH_HEAD`; it must equal current
`git rev-parse origin/main`. Stop on a mismatch or failed plan and
repeat verification from current main after any reviewed correction.
Do not merge this verification PR. The local OIDC Plan publishes only
sanitized declarations and counts, never raw values or instance keys.
If that evidence is insufficient, stop and arrange a separately reviewed
private recovery route rather than expose confidential Plan output. Do not run a local plan or apply. If the result is
unexpected, stale, or the plan workflow cannot start, stop and
investigate. If the organization Actions event policy allowing
`pull_request_target` is missing, an owner must restore the intended
policy and reconcile its state (see the policy-import example in
[`main.tf`](main.tf)). Follow the stop-and-migrate rule above if its
address is already managed under an old ID; retry verification using a
new or updated verification PR. Do not bypass plan verification.
Otherwise close the temporary PR. Re-enable the backup caller, dispatch
a fresh backup and verify it successfully renewed the correct recorded
artifact before re-enabling apply. If renewal fails, keep apply disabled
until the recorded state is established and renewed. Pushes while apply
was disabled are not replayed. While the maintenance freeze is still in
effect, fetch main again and verify that its tip matches the recorded
merge base of the successfully planned PR head. Re-enable apply and
repeat that fetch and comparison before dispatching an apply or ending
the freeze. If main has changed, stop, disable and drain apply and
backup again, and repeat
verification with a new or updated PR based on current main; rerunning
the old PR head is not sufficient. Dispatch a fresh Apply only for reviewed unapplied changes and confirm
its result. Do not dispatch an Apply when the expected changes have not
been reviewed. If no further apply is needed, an owner can close the
corresponding apply-failure issue
after confirming reconciliation and successful backup renewal.
Preserve all available artifacts; recover the passphrase or use a reviewed
migration rather than discarding state because its key is unavailable.

Local Plan uses OIDC with a scoped Variables read token and separate
provider token plus `TF_STATE_PASSPHRASE`. It requires an existing encrypted
state pointer (seed it first if absent) and never writes state.

## File layout

```text
infra/github-org/
├── versions.tf                 # OpenTofu and provider versions
├── providers.tf                # GitHub provider config
├── variables.tf                # Input variables
├── main.tf                     # All resources (org settings, Actions, memberships, teams)
├── .gitignore                  # Excludes state and any local tfvars
├── .terraform.lock.hcl         # Provider version lock (committed)
└── README.md
```
