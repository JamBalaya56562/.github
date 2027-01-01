// Trusted-base helpers for the two local OIDC Plan targets. Never load
// this module from the proposed checkout.
const repository = 'aletheia-works/.github';
const caller = repository + '/.github/workflows/opentofu-plan.yml@refs/heads/main';
const modules = new Set(['github-org', 'dotgithub']);
const sha = /^[0-9a-f]{40}$/;
const number = /^[1-9][0-9]*$/;
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

function eventFor(context, env) {
  const event = context.payload.pull_request;
  if (context.repo.owner !== 'aletheia-works' || context.repo.repo !== '.github' ||
      context.eventName !== 'pull_request_target' || context.ref !== 'refs/heads/main' ||
      env.GITHUB_WORKFLOW_REF !== caller || event?.base?.repo?.full_name !== repository ||
      event.base.ref !== 'main' || !Number.isSafeInteger(event.number) || event.number < 1 ||
      !sha.test(event.head?.sha ?? '')) {
    throw new Error('OIDC Plan requires the trusted main PR entrypoint');
  }
  return event;
}

async function current(github, context, event) {
  const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: event.number });
  return pr.state === 'open' && pr.base?.ref === 'main' && pr.base?.repo?.full_name === repository &&
      pr.head?.sha === event.head.sha && pr.head.repo?.full_name === event.head.repo?.full_name ? pr : null;
}

async function authorize({ github, context, core, env }) {
  const event = eventFor(context, env);
  const skip = reason => {
    if (env.EXPECTED_SIGNER) throw new Error('Authorized owner or head changed; discard live Plan');
    core.notice('Skipping live Plan: ' + reason + '. Credential-free validation remains available.');
    core.setOutput('allowed', 'false');
  };
  const pr = await current(github, context, event);
  if (!pr?.head?.repo || pr.user?.type === 'Bot') return skip('PR changed, closed or bot-authored');
  const result = await github.graphql('query($owner:String!,$repo:String!,$number:Int!) {' +
      'repository(owner:$owner,name:$repo) { pullRequest(number:$number) {' +
      'headRefOid headRepository { nameWithOwner } commits(last:1) { nodes { commit { oid signature { isValid state signer { login } } } } } } } }',
      { owner: context.repo.owner, repo: context.repo.repo, number: event.number });
  const signed = result.repository?.pullRequest;
  const commit = signed?.commits?.nodes?.[0]?.commit;
  const signer = commit?.signature?.signer?.login;
  if (signed?.headRefOid !== event.head.sha || signed.headRepository?.nameWithOwner !== pr.head.repo.full_name ||
      signed.commits?.nodes?.length !== 1 || commit?.oid !== event.head.sha ||
      commit.signature?.isValid !== true || commit.signature.state !== 'VALID' ||
      !same(signer, pr.user?.login) || (env.EXPECTED_SIGNER && !same(signer, env.EXPECTED_SIGNER)) ||
      !(pr.head.repo.full_name === repository || same(signer, pr.head.repo.owner?.login))) {
    return skip('current head was not signed by its owner author');
  }
  let member;
  try {
    ({ data: member } = await github.rest.orgs.getMembershipForUser({ org: context.repo.owner, username: signer }));
  } catch (error) {
    if (error.status === 404) return skip('signer is not an active organization owner');
    throw error;
  }
  if (member.state !== 'active' || member.role !== 'admin' || !same(member.user?.login, signer)) {
    return skip('signer is not an active organization owner');
  }
  core.setOutput('signer', signer);
  core.setOutput('allowed', 'true');
}

const heading = module => '## OpenTofu OIDC Plan (infra/' + module + ')';
const oidcMarker = /(?:^|\n)<!-- tofu-oidc-plan:(github-org|dotgithub):([0-9a-f]{40}):([1-9][0-9]*):([1-9][0-9]*) -->(?=\n|$)/g;
const countsPattern = /^(?:(?:no-op|read|create|update|delete|forget|create\+delete|delete\+create|create\+forget|forget\+create)=[0-9]+)(?:, (?:no-op|read|create|update|delete|forget|create\+delete|delete\+create|create\+forget|forget\+create)=[0-9]+)*$/;

const detailPattern = /^(?:data\.)?[A-Za-z_][A-Za-z0-9_-]*\.[A-Za-z_][A-Za-z0-9_-]* (?:import\+)?(?:no-op|read|create|update|delete|forget|create\+delete|delete\+create|create\+forget|forget\+create)=[1-9][0-9]*$/;

function commentForModule(comment, module) {
  if (comment.user?.login !== 'github-actions[bot]') return null;
  const body = comment.body?.replace(/\r\n/g, '\n') ?? '';
  if (body.startsWith(heading(module) + '\n')) {
    const match = [...body.matchAll(oidcMarker)].filter(m => m[1] === module).at(-1);
    return match ? { comment, match } : null;
  }
  // Convert the prior PAT-backed comment once; the retired publisher's
  // heading parser does not recognize the new OIDC heading.
  const legacyHead = /^## (?:📋 OpenTofu Plan Result \(\x60(infra\/(?:github-org|dotgithub))\x60\)|OpenTofu Plan Result \((infra\/(?:github-org|dotgithub))\))\n/;
  const previous = body.match(legacyHead)?.slice(1).find(Boolean);
  return previous === 'infra/' + module && body.includes('\n<!-- tofu-plan:infra/' + module + ' -->') ? { comment, match: null } : null;
}

async function publish({ github, context, core, env }) {
  const event = eventFor(context, env);
  const module = env.PLAN_MODULE;
  const run = env.GITHUB_RUN_NUMBER;
  const attempt = env.GITHUB_RUN_ATTEMPT;
  if (!modules.has(module) || !number.test(run ?? '') || !number.test(attempt ?? '') || !number.test(String(context.runId))) {
    throw new Error('Invalid local OIDC Plan identity');
  }
  if (!(await current(github, context, event))) return;
  const params = { ...context.repo, issue_number: event.number };
  const comments = await github.paginate(github.rest.issues.listComments, { ...params, per_page: 100 });
  const matches = comments.map(c => commentForModule(c, module)).filter(Boolean);
  if (matches.some(({ match }) => match && (BigInt(match[3]) > BigInt(run) ||
      (match[3] === run && BigInt(match[4]) > BigInt(attempt))))) {
    throw new Error('This Plan result was superseded by a newer run; inspect the latest current-head Plan');
  }
  const ready = env.AUTHORIZED === 'true' && env.PLAN_OUTCOME === 'success' && env.FRESHNESS === 'success';
  if (!ready && matches.length === 0 && env.AUTHORIZED !== 'true') return;
  let result;
  if (ready) {
    if (!['0', '2'].includes(env.PLAN_EXIT_CODE) || !number.test(env.SOURCE_RUN_ID ?? '') ||
        typeof env.PLAN_COUNTS !== 'string' || (env.PLAN_COUNTS && !countsPattern.test(env.PLAN_COUNTS)) ||
        typeof env.PLAN_DETAILS !== 'string' || env.PLAN_DETAILS.length > 20000 ||
        (env.PLAN_DETAILS && !env.PLAN_DETAILS.split('; ').every(item => detailPattern.test(item)))) {
      throw new Error('Invalid sanitized Plan result');
    }
    result = [env.PLAN_EXIT_CODE === '0' ? '**No changes.**' : '**Changes detected.**',
      'Action counts: ' + (env.PLAN_COUNTS || 'none'),
      'Recorded state run: ' + env.SOURCE_RUN_ID];
    if (env.PLAN_DETAILS) result.push('', 'Changed declarations (module paths and instance keys omitted):',
      ...env.PLAN_DETAILS.split('; ').map(item => '- `' + item + '`'));
  } else {
    result = ['**Live Plan unavailable for this head.**',
      env.AUTHORIZED !== 'true' ? 'The current head did not pass or complete the owner-signature gate.' : 'The Plan or state freshness check did not complete successfully.',
      'Credential-free validation does not compute a live infrastructure Plan.'];
  }
  const body = [heading(module), '', ...result, '', 'Planned head: ' + event.head.sha,
    'Run: https://github.com/' + repository + '/actions/runs/' + context.runId + ' (attempt ' + attempt + ')',
    '<!-- tofu-oidc-plan:' + module + ':' + event.head.sha + ':' + run + ':' + attempt + ' -->', ''].join('\n');
  if (!(await current(github, context, event))) return;
  if (matches.length) {
    for (const { comment } of matches) {
      if (!(await current(github, context, event))) return;
      await github.rest.issues.updateComment({ ...context.repo, comment_id: comment.id, body });
    }
  } else {
    await github.rest.issues.createComment({ ...params, body });
  }
  await core.summary.addRaw(body).write();
}

module.exports = { authorize, publish };
