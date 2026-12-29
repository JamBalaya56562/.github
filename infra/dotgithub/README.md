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
| `github_repository_ruleset` (`main`) | Phase 1 baseline mirrored from vivarium — required reviews, required `Commitlint` status check, signed commits, linear history, no force pushes; the repository admin role bypasses it |
| `github_issue_label` (`labels`) | The `type:` / `scope:` / `priority:` / `status:` / `ai:` labels, with the same colours and descriptions as vivarium |

CODEOWNERS lives at `.github/CODEOWNERS` as a regular committed file,
**not** managed via `github_repository_file`. Plain repo content stays
out of state and contributors can edit it through normal PRs without
needing the tofu apply pipeline.

## CI workflows

This module is operated **exclusively from GitHub Actions** — there is
no local plan or apply workflow. Plan / apply / autofix all go through thin
callers of the reusable workflows in `.github/workflows/`.

| File | Purpose |
|---|---|
| `.github/workflows/dotgithub-terraform-plan.yml` | Thin caller — `tofu plan` + PR comment for changes under `infra/dotgithub/` |
| `.github/workflows/dotgithub-terraform-apply.yml` | Thin caller — `tofu apply` on push to `main` |
| `.github/workflows/dotgithub-terraform-autofix.yml` | Thin caller — `tofu fmt -recursive` and pushes fixes back to the PR branch, for a PR from this repo or by someone with write access to it |
| `.github/workflows/seed-state.yml` | `workflow_dispatch` — one-off state bootstrap / recovery via `tofu import` (target this module by passing `working_directory=infra/dotgithub`) |

State is shipped as the `terraform-state-dotgithub` artifact and the
latest run id is tracked in the `LATEST_APPLY_RUN_ID_DOTGITHUB` repo
variable. The reusable plan/apply/autofix logic itself lives in
`terraform-plan.yml` / `terraform-apply.yml` / `terraform-autofix.yml`
— see [`infra/github-org/README.md`](../github-org/README.md#why-reusable-workflows-and-does-opentofu-care)
for the isolation rationale.

## How to run

### Routine changes

Edit the `.tf` files on a branch and open a PR. CI runs `tofu plan` and
posts the diff as a PR comment; merging to `main` triggers
`tofu apply` automatically.

Provider versions are pinned in the committed `.terraform.lock.hcl`.
Dependabot uses the OpenTofu ecosystem to update provider constraints
and the lock file. For a manual constraint change, run
`tofu init -backend=false -upgrade` in this directory, regenerate the
lock checksums for the supported platforms with `tofu providers lock`,
and commit the lock alongside the constraint. Do not run local plan or
apply; check the current commit's Plan job before merging.

### First-time bootstrap (import existing repo)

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
left off.

### Recovery (apply failed mid-run, state out of sync)

When an apply errors out part-way and a resource exists live but is
absent from state, the next apply will 422 on a uniqueness collision.
Dispatch `seed-state.yml` for that one resource (same form as the
bootstrap example above) to import it into state, then start a fresh
apply workflow run.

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
For confirmed state loss, set both recovery inputs as documented there,
using this module's `LATEST_APPLY_RUN_ID_DOTGITHUB` value. Disable both
after the first import.

### Interrupted apply

An apply creates a repository variable named after its run-ID pointer with
the suffix `_PENDING_APPLY` immediately before mutating resources. It is
cleared only after encrypted state is uploaded and the pointer is
successfully recorded. If an apply is cancelled or state publication
fails, seed, apply, plan and backup refuse to proceed while the marker
exists. The last good artifact remains available.

An owner must inspect the recorded apply run and reconcile its state
before clearing the marker. If an encrypted state artifact exists for
that run, verify its provenance and contents privately before updating
the pointer. If it does not, reconstruct the state under controlled
maintenance, without concurrent automated applies. Do not clear a marker
merely to retry a run or delete a downloadable artifact because its key
is unavailable. Preserve the last good state and recover the passphrase
or perform an explicitly reviewed migration.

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
