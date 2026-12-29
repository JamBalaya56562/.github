# OpenTofu GitHub App OIDC probe

This is a **read-only experiment**, not a migration of existing state or
credentials. It never runs apply, writes an organization resource,
downloads a production artifact, or publishes plan contents.

## Setup after merging

Create a new private GitHub App belonging to Aletheia Works, installed
only on this repository (`.github`). Disable webhooks. Grant it only:

- Organization Administration: read
- Organization Members: read
- Custom organization roles: read (not Custom repository roles)
- Repository Administration: read
- Metadata: read (automatic)

Create a workload federation policy for this exact repository, workflow
`.github/workflows/opentofu-oidc-probe.yml`, branch `main`, event
`workflow_dispatch`. Store the app's non-secret client ID as
`TOFU_OIDC_PROBE_CLIENT_ID` in the repository or the probe environment.
No App private key or PAT is required. Use the protected
`opentofu-oidc-probe` environment with main-only deployment branches
and an owner reviewer. Dispatch the workflow on main.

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

The Actions event-policy list GET API documents organization
Administration **write** even for reads. An explicit integration
permission denial is an expected limit; network, rate-limit and other
failures are inconclusive and fail the probe. For the event-policy read,
the probe logs a validated HTTP status when available and distinguishes
retryable service, timeout and rate-limit failures from other 4xx
responses that require configuration review.
The individual ruleset GET
does not expose bypass actors without write access. Selected repository
settings may also be unavailable in the response. These limits are reported
separately; a completed probe does not prove full read or apply support.

The probe does not test all managed resources, including organization
memberships and role assignments, team memberships and team repository
grants, repository security-update settings, issue labels and individual
Actions event policies. The three-resource import plan is not a plan for
either production module.

- [Actions policies API permission reference](https://docs.github.com/en/rest/actions/policies)
- [Repository ruleset API permission reference](https://docs.github.com/en/rest/repos/rules#get-a-repository-ruleset)

Verify actual token capabilities and separately review any broader
permissions and the exact production workflow trust policy before replacing
the existing token. Do not grant write permissions just to make the probe
pass. Keep the existing encrypted state and credentials unchanged.

## Regression tests

Run `bash tests/opentofu-oidc-probe.test.sh` with Bash, Mike Farah yq v4
and jq 1.6 or later. The test workflow uses fake GitHub CLI and OpenTofu
executables, not real credentials or state. It parses the path-label
configuration with yq and verifies the literal CI script glob using jq,
including mixed rules, narrower and malformed fixtures.
