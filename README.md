# aletheia-works/.github

This repository holds **org-wide defaults and shared CI** for [aletheia-works](https://github.com/aletheia-works).

| Path | Purpose |
|---|---|
| `profile/README.md` | Shown on the org landing page |
| `CODE_OF_CONDUCT.md` | Contributor Covenant 2.1 — inherited by every repo in the org |
| `SECURITY.md` | Vulnerability reporting policy |
| `CONTRIBUTING.md` | Shared contribution expectations |
| `.github/ISSUE_TEMPLATE/*.yml` | Default issue forms for new repos |
| `.github/PULL_REQUEST_TEMPLATE.md` | Default PR template |
| `.github/workflows/*.yml` | Reusable workflows (`workflow_call`) — `terraform-plan`, `terraform-apply`, `terraform-autofix`, `commitlint`, `claude-review`, `dependency-review`, `labeler`, `assign` — plus repo-local automations (thin callers such as `dotgithub-claude-review`, `seed-state`, `terraform-state-backup`, `ghqr-weekly`) |
| `actions/install-playwright/` | Composite action: `playwright install --with-deps` with the apt packages it downloads cached |
| `infra/github-org/` | OpenTofu config for org-level GitHub settings |
| `tests/` | Credential-free workflow regression tests |
| `infra/dotgithub/` | OpenTofu config for this `.github` repository's own settings |
| `brand/` | Org icon and shared brand assets |
| `mise.toml` | Tool versions for local authoring and Markdown lint CI; OpenTofu plan/apply runs in CI |

Individual repositories may override any of the org-wide health files (`SECURITY.md`, `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, issue/PR templates) by placing their own versions in the repo root or `.github/`.

## Lint

Install the local tools with `mise install`. CI checks Markdown formatting
and lint with `rumdl fmt --check .` and `rumdl check .`. Before committing,
run `rumdl fmt .` followed by `rumdl check .` to catch non-fixable findings.
CI intentionally installs the latest rumdl release from `mise.toml` rather
than pinning a version: new releases may change diagnostics even when no
Markdown files changed. Use `mise upgrade rumdl` before comparing a local
result with CI.

Run `arbitre` to inspect workflow, action and Dependabot findings locally.
ShellCheck is installed for its inline shell analysis. Workflow lint will
be added to CI after existing findings are addressed.

## Reusable workflows

Repos under `aletheia-works/` consume the workflows in `.github/workflows/` via `workflow_call`. Notable callers and patterns:

- `terraform-plan.yml` / `terraform-autofix.yml` — used by both this repo's `infra/github-org/` and `infra/dotgithub/`, and by per-repo `infra/github/` (e.g. [vivarium/infra/github/](https://github.com/aletheia-works/vivarium/tree/main/infra/github)). Caller repos pass a thin wrapper; state and secrets stay in the caller's context. Consumer repositories use `terraform-apply.yml`; the two local modules use the local-only `terraform-apply-oidc.yml`.
- `commitlint.yml` — Conventional Commits enforcement, called from each repo's CI.
- `claude-review.yml` — Claude Code review of non-draft pull requests opened by the listed authors, also when aletheia-works-bot pushed the latest commit (a lint autofix). Reviewers read the pull request from one viewpoint each, checkers try to refute what they found, and the rest is posted as one review: what matters as threads, minor points as a list in its summary. The first review covers the whole pull request, a later one what changed since the last complete review, with one more reviewer for the other users of what a fix changed. Incomplete reviews preserve their findings for later runs but do not advance the reviewed head. Among those eligible pull requests, an unchanged patch needs no new review. Otherwise, only a confirmed usage limit can pass without a completed review; the pull request and job summary identify the skipped attempt. Earlier findings are not cleared by a new review or a skipped attempt. Other failures remain red. The log and summary show the model, time, turns, usage and dropped candidates for completed findings, and available numeric usage for error results without raw error text. A gap in a protection that the base branch has as well, or may have, is only counted, as everyone can read the review and the log; for the same reason the job fails with debug logging, unless there is nothing to review. Callers run it on `pull_request_target`, pass `rules` (what the review holds the diff against) and the `CLAUDE_CODE_OAUTH_TOKEN` secret. This repository calls it through `dotgithub-claude-review.yml`.
- `dependency-review.yml`, `labeler.yml`, `assign.yml` — the same pull-request automations in every repository. This repository runs them on its own events too. `labeler.yml` reads the calling repository's own `.github/labeler.yml` rules.
- `dependabot-auto-merge.yml` is local to this repository and intentionally uses `GITHUB_TOKEN`, so dependency-only merges do not trigger a reusable-workflow release. Consumer repositories enable Dependabot auto-merge through their own trusted main workflows using the organisation bot's OIDC authentication.
- `actions/install-playwright` — a composite action rather than a workflow: callers use it as a step, `uses: aletheia-works/.github/actions/install-playwright@<sha> # vX.Y.Z`, with `browsers` and the `command` that runs their own Playwright CLI.

The reusables are versioned. `release.yml` cuts a `vX.Y.Z` tag and a GitHub release whenever one of them changes on `main`, bumping major for a breaking change, minor for `feat`, patch for anything else. Callers pin `uses: aletheia-works/.github/.github/workflows/<name>.yml@<sha> # vX.Y.Z`; Dependabot follows the tag and moves the SHA and the comment together. A `# main` comment beside a SHA is one Dependabot can never update.

A reusable workflow runs with the permissions its caller grants, so each caller job grants the permissions required by the called workflow and its jobs.

See [`infra/github-org/README.md`](./infra/github-org/README.md) for the org-state Terraform layout, [`infra/dotgithub/README.md`](./infra/dotgithub/README.md) for this `.github` repo's own settings, and each repo's own `infra/github/README.md` for per-repo settings.

## License

Apache License 2.0.
