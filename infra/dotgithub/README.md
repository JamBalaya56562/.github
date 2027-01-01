# `infra/dotgithub/` — `.github` repository settings as code

OpenTofu configuration that manages the
[`aletheia-works/.github`](https://github.com/aletheia-works/.github)
repository itself (settings, topics, the main branch ruleset) declaratively.

This module is intentionally separate from
[`infra/github-org/`](../github-org/) so that organization-level state
(org settings, security manager team, Actions permissions) and
repository-level state evolve independently and reviewers can tell at a
glance which surface a change touches. Each module has its own state
artifact and `LATEST_APPLY_RUN_ID*` repo variable so the two never
overwrite each other.

For per-repository settings of *other* repos in the org (vivarium etc.)
see each repo's own `infra/github/`.

## Managed resources

All resources live in `main.tf`.

| Resource | Notes |
|---|---|
| `github_repository` (`this`) | The `.github` repo itself — description, topics, feature toggles, merge strategy, `delete_branch_on_merge`, `web_commit_signoff_required`. Carries `lifecycle { prevent_destroy = true }` |
| `github_repository_ruleset` (`main`) | Phase 1 baseline mirrored from vivarium — required review-thread resolution, required `Commitlint` and `review / review` status checks, signed commits, linear history, no force pushes; the repository admin role bypasses it |
| `github_issue_label` (`labels`) | The `type:` / `scope:` / `priority:` / `status:` / `ai:` labels, with the same colours and descriptions as vivarium |

CODEOWNERS lives at `.github/CODEOWNERS` as a regular committed file,
**not** managed via `github_repository_file`. Plain repo content stays
out of state and contributors can edit it through normal PRs without
needing the tofu apply pipeline.

## CI workflows

This module is operated **exclusively from GitHub Actions** — there is
no local plan or apply workflow. Local Plan uses `opentofu-plan.yml`;
Apply and Autofix use thin callers of the reusable workflows.

Live Plan is automatic only for the current PR head signed by its active
organization Owner author, from that Owner's fork or this repository.
All relevant PRs receive credential-free formatting and validation.

| File | Purpose |
|---|---|
| `.github/workflows/opentofu-validate.yml` | Credential-free formatting and validation for both local modules |
| `.github/workflows/opentofu-plan.yml` | Local OIDC Plan + sanitized PR comments for both modules |
| `.github/workflows/dotgithub-terraform-apply.yml` | Thin caller — `tofu apply` on push to `main` |
| `.github/workflows/dotgithub-terraform-autofix.yml` | Thin caller — `tofu fmt -recursive` and pushes fixes back to the PR branch, for a PR from this repo or by someone with write access to it |
| `.github/workflows/dotgithub-terraform-state-backup.yml` | Thin caller — weekly and post-apply renewal of this module's recorded encrypted state artifact |
| `.github/workflows/seed-state.yml` | `workflow_dispatch` — one-off state bootstrap / recovery via `tofu import` (target this module by passing all three module inputs from the bootstrap example) |

State is shipped as the `terraform-state-dotgithub` artifact and the
latest run id is tracked in the `LATEST_APPLY_RUN_ID_DOTGITHUB` repo
variable. Local Plan and reusable Apply/autofix logic live in
`opentofu-plan.yml` / `terraform-apply-oidc.yml` / `terraform-autofix.yml`
— see [`infra/github-org/README.md`](../github-org/README.md#why-reusable-workflows-and-does-opentofu-care)
for the isolation rationale.

## How to run

### Routine changes

Edit the `.tf` files on a branch and open a PR. Credential-free validation
runs on relevant PRs, while live Plan and its PR comment require the
active organization Owner who opened the PR to sign its current head.
Local Plans use the `opentofu-local-plan-<PR number>` queue. Each module
reads its own live state pointer, checks for pending Apply, and verifies
the pointer again before publishing. The comment reports sanitized action
counts and changed static resource declarations (without instance keys),
the exact head, state run and producing run attempt. No raw Plan or state
is published. An older run cannot overwrite a newer OIDC result.
Verify that the latest module Plan job succeeded and the comment matches
its head, run and attempt. A dead, failed or cancelled job can leave an
older comment behind; never treat that comment as current evidence.
Merging to `main` triggers `tofu apply` automatically.

Apply authenticates as the existing GitHub App through OIDC, without the
PAT. It saves an encrypted Plan on the runner and applies that exact Plan
after checking the recorded state pointer. Only a successful Apply and
encrypted state upload advance the pointer, followed by automatic backup.
Interrupted Applies retain encrypted partial state for recovery.
All files that can trigger an automatic Apply also trigger the PR Plan.
For changes that need live Plan review, use an Owner-signed PR and review
the Plan for its current head before merging. A skipped or failed Plan
is not evidence of no changes. Apply computes a fresh Plan on main,
so drift outside OpenTofu can still differ from the PR result.
Before minting tokens and again before creating the pending marker, Apply
checks whether main still has exactly the same Apply inputs. Unrelated
main commits do not block the run, but changed inputs or an unverifiable
tree stop it before mutation. Re-running an Apply checks the pending
marker with a read-only Variables token and refuses all mutation. It
reports unresolved recovery if the marker exists, or alerts the owner
if the marker cannot be verified. A rerun that verifies the marker is
absent does not file a new failure issue. If a required Apply was
cancelled, failed,
or superseded without a newer successful run, verify the state pointer
and pending marker, then dispatch a fresh Apply on current main. If a
pending marker exists, reconcile it first using the recovery procedure
below.

Provider versions are pinned in the committed `.terraform.lock.hcl`.
Dependabot uses the OpenTofu ecosystem to update provider constraints
and the lock file. For a manual constraint change, run
`tofu init -backend=false -upgrade` in this directory, regenerate the
lock checksums for the supported platforms with `tofu providers lock`,
and commit the lock alongside the constraint. Dependabot-authored PRs
receive credential-free validation but no live Plan. To review a provider
bump with live Plan, open a replacement PR with an Owner-signed head
before allowing the bot PR to merge. Do not run local plan or apply.

### Claude review gate

The required `review / review` check waits for the shared Claude review to
finish and post findings on an eligible PR. Resolve its review threads
before merging. Ineligible authors and drafts skip the job, and an
unchanged, previously reviewed diff can skip the review. A confirmed
Claude usage or rate limit allows the check to succeed with an explicit
uncompleted-review notice; it does not mean the code was reviewed.
Other failures remain blocking.

Do not re-run a review for an old PR head. Re-runs retain their original
event and commit, and the PR-wide concurrency group intentionally cancels
in-flight reviews to save usage. Before re-running, compare the run's
head SHA with the current PR head SHA. If an older re-run cancels the
current review, re-run the cancelled run for the **current** head, not
the old usage-limit attempt. Fix external problems (such as authentication
or CLI installation) before retrying the current head.

If the organization Actions event policy for
`dotgithub-claude-review.yml` is missing or no longer permits
`pull_request_target`, a review check may never be reported, even on a
bot PR. Before restoring the policy, an organization owner must freeze
changes affecting the org module and disable and drain both
`org-terraform-apply.yml` and `org-terraform-state-backup.yml`.
Follow the [organization recovery procedure](../github-org/README.md#interrupted-apply),
including its stop-and-migrate rule for replaced resources, verification,
and safe re-enablement steps. Restore only the narrowly scoped policy,
then obtain a fresh eligible run for the current head.

Because the review runs using the base branch workflow, a defect in that
workflow can also block the PR that fixes it. Only an organization owner
should coordinate a narrowly scoped, independently reviewed corrective PR
using the existing repository-admin bypass if the required check cannot
run correctly. Verify other applicable checks and, if the changed files
trigger an OpenTofu Plan, verify its current-head result before merging.
A repair limited to the Claude review workflow does not trigger a Plan.
Never bypass applicable state or plan verification, or use this exception
for routine changes. Verify a fresh ordinary review after the repair.
Do not disable required checks to work around routine failures.

Open PRs intended for merge to `main` against `main` from the start.
Retargeting a PR can change its diff without changing the head SHA:
the review caller does not run on the `edited` event, and its history
marker identifies the reviewed head, not the original base. Re-running or
reopening the same PR alone can therefore skip review of the new diff.
If a PR was retargeted, do not rely on the old green check. Turn off its
auto-merge and use a replacement PR targeting `main`; carry forward
applicable unresolved findings and verify a freshly completed full review
of the replacement before merging or enabling auto-merge.

### First-time bootstrap (import existing repo)

Before the first import, disable and drain the module's apply and
backup callers using the [recovery procedure](#interrupted-apply) below.
Keep them disabled until all imports and verification are complete.

The `.github` repository pre-existed this module, so
`github_repository.this` and `github_repository_ruleset.main` have to
be imported into state once before the first apply. Run
`seed-state.yml`, passing `working_directory`, `state_artifact_name`,
and `state_run_id_variable` so the import lands in this module's state
rather than the org module's:

```bash
gh workflow run seed-state.yml --repo aletheia-works/.github \
  -f working_directory=infra/dotgithub \
  -f state_artifact_name=terraform-state-dotgithub \
  -f state_run_id_variable=LATEST_APPLY_RUN_ID_DOTGITHUB \
  -f import_address=github_repository.this \
  -f import_id=.github

gh workflow run seed-state.yml --repo aletheia-works/.github \
  -f working_directory=infra/dotgithub \
  -f state_artifact_name=terraform-state-dotgithub \
  -f state_run_id_variable=LATEST_APPLY_RUN_ID_DOTGITHUB \
  -f import_address=github_repository_ruleset.main \
  -f import_id=.github:23665020
```

Each run uploads the updated state artifact and points
`LATEST_APPLY_RUN_ID_DOTGITHUB` at it, so the next
`dotgithub-terraform-apply` run picks up where the previous import
left off. Before re-enabling apply, follow the verification and
backup steps below.

### Recovery (apply failed mid-run, state out of sync)

When an apply errors out part-way, some resources may exist live but
be absent from the saved state. Reconcile the pending marker as described
below before dispatching `seed-state.yml` for the missing resources.
Use the module inputs from the bootstrap examples above for each
import. Verify all imports before re-enabling apply.

## State management

State lives only as the encrypted `terraform-state-dotgithub` GitHub
Actions artifact (90-day retention). The backup workflow uploads a new artifact weekly and
after a successful apply, then moves the recorded run-ID variable. The
recorded artifact retains its original expiry if that variable is not
updated. State is not published to Release Assets. A `concurrency`
group keyed on the state artifact name serializes apply / seed-state /
backup runs against this module so the artifact and the
`LATEST_APPLY_RUN_ID_DOTGITHUB` repo variable can never be updated by
two runs at once. Plan only reads the state and runs
in its own per-PR group. Once the run-id variable is set, plan, apply
and seed-state fail if its artifact cannot be downloaded instead of
carrying on with an empty state (see `infra/github-org/README.md`).
For confirmed state loss, disable and drain the apply and backup
callers before the first recovery import. Use all three module inputs
from the bootstrap examples plus both recovery inputs as documented
there, using this module's `LATEST_APPLY_RUN_ID_DOTGITHUB` value.
After the first import, disable both recovery inputs and import each
remaining live resource in a fresh run. Verify all imports and follow
the verification and backup steps below before re-enabling apply.

### Interrupted apply

An apply creates a repository variable named after its run-ID pointer with
the suffix `_PENDING_APPLY` immediately before mutating resources. It is
cleared only after a successful apply, encrypted state upload, and
pointer publication. Any failed or cancelled apply, including a failed
first apply with no state file, retains its marker for owner inspection.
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
`dotgithub-terraform-apply.yml` and `dotgithub-terraform-state-backup.yml` in the Actions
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
`working_directory=infra/dotgithub`, `state_artifact_name=terraform-state-dotgithub`,
and `state_run_id_variable=LATEST_APPLY_RUN_ID_DOTGITHUB`). Seed imports only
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
`pull_request_target` is missing, follow the [org recovery procedure](../github-org/README.md#interrupted-apply).
Before restoring that policy or making any org state edit or import,
also freeze changes affecting the org module and disable and drain
`org-terraform-apply.yml` and `org-terraform-state-backup.yml` as well.
Follow that procedure, including its stop-and-migrate rule for a replaced
resource; retry verification using a new or updated verification PR.
Verify both affected modules before re-enabling either apply.
Do not bypass plan verification.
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
the old PR head is not sufficient. Dispatch a fresh apply only for
reviewed unapplied changes and confirm its result. If no further apply is
needed, an owner can close the corresponding apply-failure issue after confirming
reconciliation and successful backup renewal.

The failed Apply log reports only an exit code, counts, heuristic error classes,
and allowlisted resource types/actions. It does not expose raw provider
responses, addresses, or sensitive values. Raw diagnostics and the saved
Plan are deleted on the runner. Use the sanitized summary, the reviewed
Plan and private live-resource inspection to diagnose failures. If those
are insufficient, stop and arrange a separately reviewed private
investigation; never publish the raw diagnostics or retry uncertain state.

Preserve all available artifacts; recover the passphrase or use a reviewed
migration rather than discarding state because its key is unavailable.

Local Plan uses OIDC with a scoped Variables read token and separate
provider token plus `TF_STATE_PASSPHRASE`. It requires an existing encrypted
state pointer (seed it first if absent) and never writes state.

## File layout

```text
infra/dotgithub/
├── versions.tf                 # OpenTofu and provider versions
├── providers.tf                # GitHub provider config
├── variables.tf                # Input variables (just github_owner)
├── main.tf                     # github_repository, github_repository_ruleset, github_issue_label
├── .terraform.lock.hcl         # Provider version lock (committed)
├── .gitignore                  # Excludes local provider cache and state
└── README.md
```
