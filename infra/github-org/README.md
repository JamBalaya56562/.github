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
| `restapi_object.actions_policy` | Org Actions policies allowing `pull_request_target` for the listed workflows in `var.pull_request_target_repositories` (GitHub blocks it in public repos by default from 2026-12-02). Managed via `Mastercard/restapi` until `integrations/github` gains a native resource. The token needs the `admin:org` scope. |

A short list of org attributes that the provider does **not** cover yet
(2FA enforcement, several Repo-policy toggles, Organization Rulesets,
Custom repository roles) is documented in the trailing comment block
of `main.tf` — those are managed via the GitHub UI until the provider
catches up.

## CI workflows

Shared plan/apply logic lives in `.github/workflows/terraform-plan.yml` and
`.github/workflows/terraform-apply.yml` as **reusable workflows** (`on:
workflow_call`). Each consumer repo calls them through a thin wrapper.

| File | Purpose |
|---|---|
| `.github/workflows/terraform-plan.yml` | Reusable — `tofu plan` + PR comment |
| `.github/workflows/terraform-apply.yml` | Reusable — `tofu apply` + auto-filed failure issue |
| `.github/workflows/terraform-autofix.yml` | Reusable — `tofu fmt -recursive` and pushes fixes back to the PR branch, for a PR from the calling repo or by someone with write access to it |
| `.github/workflows/org-terraform-plan.yml` | Thin caller for this repo's `infra/github-org/` |
| `.github/workflows/org-terraform-apply.yml` | Thin caller for this repo's `infra/github-org/` |
| `.github/workflows/org-terraform-autofix.yml` | Thin caller — runs `terraform-autofix` against `infra/github-org/` |
| `.github/workflows/seed-state.yml` | `workflow_dispatch` — one-off state bootstrap / recovery via `tofu import` |
| `.github/workflows/terraform-state-backup.yml` | Weekly + post-apply renewal of the encrypted state artifact |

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
  (`terraform-state`), and each PR's plan runs in its own
  `terraform-state-plan-<PR number>` group.
- **Secrets** flow via `secrets: inherit` — `TF_TOKEN_GITHUB` and
  `TF_STATE_PASSPHRASE` are resolved in the caller repo. Reusable
  workflows never see each other's secrets store.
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
PRs through `org-terraform-plan.yml` / `org-terraform-apply.yml`, and
state-affecting operations (initial bootstrap, post-failure recovery)
go through the `seed-state.yml` dispatch workflow.

### Routine changes

Edit the `.tf` files on a branch and open a PR. CI runs `tofu plan` and
posts the diff as a PR comment; merging to `main` triggers
`tofu apply` automatically.

### First-time bootstrap (import existing org)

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
so they do not need to be imported.

Each run uploads the updated state artifact and points
`LATEST_APPLY_RUN_ID` at it, so the next `org-terraform-apply` run
picks up where the previous import left off.

### Recovery (apply failed mid-run, state out of sync)

When an apply errors out part-way and a resource exists live but is
absent from state, the next apply will 422 on a uniqueness collision.
Dispatch `seed-state.yml` for that one resource (same form as the
bootstrap example above) to import it into state, then start a fresh
apply workflow run.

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

Once `LATEST_APPLY_RUN_ID` is set, plan, apply and seed-state fail if
its artifact cannot be downloaded instead of carrying on with an empty
state. To rebuild a confirmed lost state, dispatch `seed-state.yml` with
`start_from_empty_state=true` and `expected_recovery_source` set to the
exact current value of `LATEST_APPLY_RUN_ID`. Once the first import
succeeds, disable both recovery inputs and import each remaining resource
in its own fresh workflow run. Never chain seed and apply in the same run.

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
infra/github-org/
├── versions.tf                 # OpenTofu and provider versions
├── providers.tf                # GitHub provider config
├── variables.tf                # Input variables
├── main.tf                     # All resources (org settings, Actions, memberships, teams)
├── .gitignore                  # Excludes state and any local tfvars
├── .terraform.lock.hcl         # Provider version lock (committed)
└── README.md
```
