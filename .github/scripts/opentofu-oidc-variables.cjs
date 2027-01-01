const { randomUUID } = require('node:crypto');
const base = 'https://api.github.com';
const variables = '/repos/aletheia-works/.github/actions/variables';

async function request(fetch, method, endpoint, bearer, statuses, body) {
  let response;
  try {
    response = await fetch(base + endpoint, {
      method, redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: 'Bearer ' + bearer,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2026-03-10',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new Error('GitHub API request failed: ' + method + ' (transport)');
  }
  if (!statuses.includes(response.status)) {
    throw new Error('GitHub API request failed: ' + method + ' (HTTP ' + response.status + ')');
  }
  if ([204, 404].includes(response.status) || (method === 'POST' && endpoint === variables)) return { status: response.status };
  try {
    return { status: response.status, data: await response.json() };
  } catch {
    throw new Error('Unexpected GitHub API response');
  }
}

function identity(env, context) {
  const runId = String(context.runId);
  const attempt = env.GITHUB_RUN_ATTEMPT;
  if (!/^\d+$/.test(runId) || !/^\d+$/.test(attempt ?? '')) throw new Error('Missing probe identity');
  return 'OIDC_STATE_POINTER_PROBE_' + runId + '_' + attempt;
}

function probeValues(env, context) {
  const name = identity(env, context);
  if (env.PROBE_NAME !== name || !/^[0-9a-f-]{36}$/.test(env.PROBE_MARKER ?? '')) throw new Error('Unexpected probe identity');
  return { name, path: variables + '/' + name, created: 'probe-created:' + env.PROBE_MARKER, updated: 'probe-updated:' + env.PROBE_MARKER };
}

async function mintVariablesToken({ core, env, fetch, access = 'write' }) {
  if (!['read', 'write'].includes(access)) throw new Error('Invalid Variables permission');
  if (!env.CLIENT_ID) throw new Error('Missing App client ID');
  const query = '?client_id=' + encodeURIComponent(env.CLIENT_ID);
  let oidc;
  try {
    oidc = await core.getIDToken('https://github.com/login/oauth');
  } catch {
    throw new Error('Could not obtain GitHub Actions OIDC token');
  }
  if (typeof oidc !== 'string' || !oidc) throw new Error('Missing OIDC token');
  core.setSecret(oidc);
  const { data: installation } = await request(fetch, 'GET', '/orgs/aletheia-works/installation' + query, oidc, [200]);
  if (!Number.isSafeInteger(installation?.id) || installation.id <= 0 ||
      installation.account?.login !== 'aletheia-works') throw new Error('Unexpected app installation');
  const { data: issued } = await request(fetch, 'POST', '/app/installations/' + installation.id + '/access_tokens' + query, oidc, [201], {
    repositories: ['.github'],
    permissions: { actions_variables: access },
  });
  const token = issued?.token;
  if (typeof token !== 'string' || !token) throw new Error('Missing installation token');
  core.setSecret(token);
  // Export immediately so the separate always-run cleanup can revoke even
  // when validation below fails. Never export an unmasked credential.
  core.setOutput('token', token);
  if (issued.permissions?.actions_variables !== access ||
      Object.entries(issued.permissions).some(([key, value]) =>
        key !== 'actions_variables' && !(key === 'metadata' && value === 'read'))) {
    throw new Error('Unexpected installation token permissions; refusing to write');
  }
  const { data: repos } = await request(fetch, 'GET', '/installation/repositories?per_page=100', token, [200]);
  if (repos?.total_count !== 1 || repos.repositories?.length !== 1 ||
      repos.repositories[0].full_name !== 'aletheia-works/.github') {
    throw new Error('Unexpected installation token repository scope; refusing to write');
  }
  core.info('PASS: token restricted to .github and Variables ' + access);
  return token;
}

async function mint({ core, context, env, fetch }) {
  const name = identity(env, context);
  const marker = randomUUID();
  await mintVariablesToken({ core, env, fetch });
  core.setOutput('name', name);
  core.setOutput('marker', marker);
  core.setOutput('scoped', 'true');
}

async function revokeVariablesToken({ core, token, fetch }) {
  core.setSecret(token);
  await request(fetch, 'DELETE', '/installation/token', token, [204]);
  core.info('PASS: installation token revoked');
}

async function readPlanPointer({ core, env, fetch, requireExpected = false }) {
  if (requireExpected && !/^[1-9][0-9]*$/.test(env.EXPECTED_RUN_ID ?? '')) throw new Error('Missing expected Plan state pointer');
  const target = {
    'plan-github-org': { variable: 'LATEST_APPLY_RUN_ID', artifact: 'terraform-state', directory: 'infra/github-org' },
    'plan-dotgithub': { variable: 'LATEST_APPLY_RUN_ID_DOTGITHUB', artifact: 'terraform-state-dotgithub', directory: 'infra/dotgithub' },
  };
  if (!Object.hasOwn(target, env.PLAN_OPERATION) || !env.VARIABLES_TOKEN) throw new Error('Unexpected Plan target');
  const { variable, artifact, directory } = target[env.PLAN_OPERATION];
  const marker = await request(fetch, 'GET', variables + '/' + variable + '_PENDING_APPLY', env.VARIABLES_TOKEN, [200, 404]);
  if (marker.status !== 404) throw new Error('Unresolved apply; refusing to plan');
  // A missing marker is meaningful only when repository variables are readable.
  await request(fetch, 'GET', variables + '?per_page=1', env.VARIABLES_TOKEN, [200]);
  const { data } = await request(fetch, 'GET', variables + '/' + variable, env.VARIABLES_TOKEN, [200]);
  if (data?.name !== variable || typeof data.value !== 'string' || !/^[1-9][0-9]*$/.test(data.value)) {
    throw new Error('Missing or invalid recorded state pointer');
  }
  if (env.EXPECTED_RUN_ID && data.value !== env.EXPECTED_RUN_ID) throw new Error('Recorded state changed during plan; discard result');
  const latestMarker = await request(fetch, 'GET', variables + '/' + variable + '_PENDING_APPLY', env.VARIABLES_TOKEN, [200, 404]);
  if (latestMarker.status !== 404) throw new Error('Unresolved apply; refusing to plan');
  core.setOutput('run_id', data.value);
  core.setOutput('artifact', artifact);
  core.setOutput('directory', directory);
  core.info('PASS: recorded state pointer and pending marker checked');
}

async function probe({ core, context, env, fetch }) {
  if (env.PROBE_SCOPED !== 'true' || !env.PROBE_TOKEN) throw new Error('Missing verified token');
  const token = env.PROBE_TOKEN;
  core.setSecret(token);
  const { name, path, created, updated } = probeValues(env, context);
  core.info('Probe variable: ' + name + ' (non-secret ownership marker: ' + env.PROBE_MARKER + ')');
  // POST never overwrites an existing variable. A random marker also
  // lets cleanup reconcile an ambiguous create without deleting others.
  await request(fetch, 'POST', variables, token, [201], { name, value: created });
  const { data: read } = await request(fetch, 'GET', path, token, [200]);
  if (read?.name !== name || read.value !== created) throw new Error('Probe create readback mismatch');
  await request(fetch, 'PATCH', path, token, [204], { name, value: updated });
  const { data: changed } = await request(fetch, 'GET', path, token, [200]);
  if (changed?.name !== name || changed.value !== updated) throw new Error('Probe update readback mismatch');
  core.info('PASS: isolated variable create, read and update');
}

// Best effort on normal failure/cancellation. Force-cancel or runner loss
// can prevent cleanup; installation tokens expire automatically.
async function cleanup({ core, context, env, fetch }) {
  const token = env.PROBE_TOKEN;
  if (!token) return;
  core.setSecret(token);
  try {
    if (env.PROBE_SCOPED === 'true') {
      const { name, path, created, updated } = probeValues(env, context);
      core.info('Checking disposable variable: ' + name);
      const current = await request(fetch, 'GET', path, token, [200, 404]);
      if (current.status === 404) {
        core.info('PASS: isolated variable absent');
      } else {
        if (current.data?.name !== name || ![created, updated].includes(current.data.value)) {
          throw new Error('Probe variable ownership could not be verified; refusing deletion');
        }
        await request(fetch, 'DELETE', path, token, [204]);
        core.info('PASS: isolated variable deleted');
      }
    }
  } finally {
    await revokeVariablesToken({ core, token, fetch });
  }
}

module.exports = { mint, probe, cleanup, mintVariablesToken, revokeVariablesToken, readPlanPointer };
