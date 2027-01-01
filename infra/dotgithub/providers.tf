# GitHub provider configuration.
#
# Authentication:
# - Reads a GitHub token from GITHUB_TOKEN.
# - This module is operated exclusively from GitHub Actions. Plan and Apply
#   use OIDC GitHub App installation tokens; seed-state still uses
#   secrets.TF_TOKEN_GITHUB.

provider "github" {
  owner = var.github_owner
}
