# OpenTofu GitHub App OIDC probe

This is a **read-only experiment**, not a migration of existing state or
credentials. It never runs apply, writes an organization resource,
downloads a production artifact, or publishes plan contents.

## Setup after merging

Create a new private GitHub App belonging to Aletheia Works, installed
only on this repository (`.github`). Disable webhooks. Grant it only:

- Organization Administration: read
- Organization Members: read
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

The probe explicitly requests only read permissions, tests the API
endpoints used by the organization and repository configurations, and
attempts an isolated three-resource OpenTofu import-only plan. Its logs
contain only check labels and a fixed summary; the temporary module and
logs are removed. It does not use or store the production state key.

## Limits and next step

The organization Actions event-policy GET API currently documents
Administration **write** as necessary, even for reads. A read-only
probe may therefore be unable to read these policies. Do not assume it
proves the complete existing module or apply is supported. Do not grant
write permissions simply to make the probe pass.

[API permission reference](https://docs.github.com/en/rest/actions/policies)

Verify the token's actual capabilities and separately review any
broader permissions and the exact production workflow trust policy
before replacing the existing token. Keep the current encrypted state
and credentials unchanged throughout this experiment.
