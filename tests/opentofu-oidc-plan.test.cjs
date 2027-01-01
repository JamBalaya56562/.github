const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { authorize, publish } = require('../.github/scripts/opentofu-oidc-plan.cjs');

const head = 'a'.repeat(40);
const source = '123';
const repo = 'aletheia-works/.github';
const workflow = fs.readFileSync('.github/workflows/opentofu-plan.yml', 'utf8').replace(/\r\n/g, '\n');

function fixture() {
  const pr = { state: 'open', base: { ref: 'main', repo: { full_name: repo } }, head: { sha: head, repo: { full_name: 'Owner/.github', owner: { login: 'Owner' } } }, user: { type: 'User', login: 'Owner' } };
  const context = { repo: { owner: 'aletheia-works', repo: '.github' }, ref: 'refs/heads/main', eventName: 'pull_request_target', payload: { pull_request: { number: 17, ...structuredClone(pr) } }, runId: 987 };
  const signed = { headRefOid: head, headRepository: { nameWithOwner: 'Owner/.github' }, commits: { nodes: [{ commit: { oid: head, signature: { isValid: true, state: 'VALID', signer: { login: 'Owner' } } } }] } };
  const member = { state: 'active', role: 'admin', user: { login: 'Owner' } };
  const outputs = {}, comments = [], writes = [];
  const core = { setOutput(k,v) { outputs[k]=v; }, notice() {}, summary: { addRaw() { return this; }, async write() {} } };
  const github = {
    graphql: async () => ({ repository: { pullRequest: signed } }),
    paginate: async () => comments,
    rest: {
      pulls: { get: async () => ({ data: pr }) },
      orgs: { getMembershipForUser: async () => ({ data: member }) },
      issues: {
        listComments() {},
        async updateComment(arg) { writes.push(arg); comments.find(c => c.id === arg.comment_id).body = arg.body; },
        async createComment(arg) { writes.push(arg); comments.push({ id: comments.length + 10, body: arg.body, user: { login: 'github-actions[bot]' } }); },
      },
    },
  };
  const env = { GITHUB_WORKFLOW_REF: repo + '/.github/workflows/opentofu-plan.yml@refs/heads/main', GITHUB_RUN_NUMBER: '12', GITHUB_RUN_ATTEMPT: '1', PLAN_MODULE: 'github-org', AUTHORIZED: 'true', FRESHNESS: 'success', PLAN_OUTCOME: 'success', PLAN_EXIT_CODE: '0', PLAN_COUNTS: 'no-op=19', PLAN_DETAILS: '', SOURCE_RUN_ID: source };
  return { pr, context, signed, member, outputs, comments, writes, env, github,
    authorize: (extra={}) => authorize({ github, context, core, env: { ...env, ...extra } }),
    publish: (extra={}) => publish({ github, context, core, env: { ...env, ...extra } }) };
}

test('OIDC Plan authenticates only the verified active Owner author of the exact current head', async () => {
  const f = fixture();
  await f.authorize();
  assert.deepEqual(f.outputs, { signer: 'Owner', allowed: 'true' });
  for (const change of [
    f => f.pr.user.type = 'Bot',
    f => f.pr.state = 'closed',
    f => f.pr.head.sha = 'b'.repeat(40),
    f => f.pr.base.ref = 'other',
    f => f.signed.commits.nodes[0].commit.signature.isValid = false,
    f => f.signed.commits.nodes[0].commit.signature.state = 'INVALID',
    f => f.signed.commits.nodes[0].commit.oid = 'b'.repeat(40),
    f => f.signed.headRepository.nameWithOwner = 'Other/.github',
    f => f.member.user.login = 'Other',
    f => { f.pr.head.repo = null; f.context.payload.pull_request.head.repo = null; },
    f => f.signed.commits.nodes[0].commit.signature.signer.login = 'NotOwner',
    f => f.signed.headRefOid = 'b'.repeat(40),
    f => f.pr.head.repo.owner.login = 'Other',
    f => f.member.role = 'member',
    f => f.member.state = 'pending',
  ]) {
    const skipped = fixture();
    change(skipped);
    await skipped.authorize();
    assert.equal(skipped.outputs.allowed, 'false');
  }
  await assert.rejects(f.authorize({ GITHUB_WORKFLOW_REF: 'other' }), /trusted main/);
  for (const [field, value] of [['eventName', 'pull_request'], ['ref', 'refs/heads/other']]) {
    const wrong = fixture();
    wrong.context[field] = value;
    await assert.rejects(wrong.authorize(), /trusted main/);
  }
  const sameRepo = fixture();
  sameRepo.pr.head.repo = { full_name: repo, owner: { login: 'aletheia-works' } };
  sameRepo.context.payload.pull_request.head.repo = structuredClone(sameRepo.pr.head.repo);
  sameRepo.signed.headRepository.nameWithOwner = repo;
  await sameRepo.authorize();
  assert.equal(sameRepo.outputs.allowed, 'true');
  // With repository identity valid, a different signer must still fail.
  sameRepo.signed.commits.nodes[0].commit.signature.signer.login = 'Other';
  sameRepo.member.user.login = 'Other';
  await sameRepo.authorize();
  assert.equal(sameRepo.outputs.allowed, 'false');
  for (const status of [404, 403, 500]) {
    const denied = fixture();
    denied.github.rest.orgs.getMembershipForUser = async () => { throw Object.assign(new Error('membership API failed'), { status }); };
    if (status === 404) {
      await denied.authorize();
      assert.equal(denied.outputs.allowed, 'false');
    } else await assert.rejects(denied.authorize(), /membership API failed/);
  }
  f.member.role = 'member';
  await assert.rejects(f.authorize({ EXPECTED_SIGNER: 'Owner' }), /changed/);
});

test('sanitized Plan is bound to exact head and source state, replacing only known bot comments', async () => {
  const f = fixture();
  const prev = '## OpenTofu Plan Result (infra/github-org)\nold\n<!-- tofu-plan:infra/github-org -->';
  f.comments.push({ id: 1, body: prev, user: { login: 'github-actions[bot]' } },
    { id: 2, body: prev, user: { login: 'not-the-bot' } },
    { id: 3, body: '## OpenTofu Plan Result (infra/dotgithub)\nold\n<!-- tofu-plan:infra/dotgithub -->', user: { login: 'github-actions[bot]' } });
  await f.publish();
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].comment_id, 1);
  assert.match(f.writes[0].body, /No changes/);
  assert.ok(f.writes[0].body.includes('Planned head: ' + head));
  assert.ok(f.writes[0].body.includes('Recorded state run: ' + source));
  assert.ok(f.writes[0].body.includes('no-op=19'));
  await f.publish({ PLAN_EXIT_CODE: '2', PLAN_COUNTS: 'update=1, no-op=18', PLAN_DETAILS: 'restapi_object.actions_policy update=1', GITHUB_RUN_NUMBER: '13' });
  assert.match(f.writes[1].body, /Changes detected/);
  assert.match(f.writes[1].body, /restapi_object\.actions_policy update=1/);
  await assert.rejects(f.publish(), /superseded/);
  await f.publish({ GITHUB_RUN_NUMBER: '14', FRESHNESS: 'failure' });
  assert.match(f.writes[2].body, /Live Plan unavailable/);
  assert.doesNotMatch(f.writes[2].body, /No changes|Changes detected|no-op=19/);
  f.pr.head.sha = 'b'.repeat(40);
  await f.publish({ GITHUB_RUN_NUMBER: '15' });
  assert.equal(f.writes.length, 3);
});

test('denied or errored authorization stays quiet; first authorized failure is explicitly unavailable', async () => {
  const f = fixture();
  await f.publish({ AUTHORIZED: 'false' });
  await f.publish({ AUTHORIZED: '' });
  assert.equal(f.writes.length, 0);
  await f.publish({ PLAN_OUTCOME: 'failure' });
  assert.match(f.writes[0].body, /Live Plan unavailable/);
  assert.doesNotMatch(f.writes[0].body, /No changes/);
  await assert.rejects(f.publish({ PLAN_COUNTS: 'private raw state' }), /Invalid sanitized/);
  await assert.rejects(f.publish({ SOURCE_RUN_ID: '0' }), /Invalid sanitized/);
  await assert.rejects(f.publish({ PLAN_DETAILS: 'github_repository.x[PRIVATE_KEY] update=1' }), /Invalid sanitized/);
  await f.publish({ PLAN_MODULE: 'dotgithub', PLAN_EXIT_CODE: '2', PLAN_COUNTS: 'forget=1', PLAN_DETAILS: 'github_repository.x forget=1' });
  assert.match(f.writes[1].body, /infra\/dotgithub/);
  assert.match(f.writes[1].body, /forget=1/);
  assert.match(f.writes[1].body, /module paths and instance keys omitted/);
  await f.publish({ AUTHORIZED: '', GITHUB_RUN_NUMBER: '13' });
  assert.match(f.writes[2].body, /did not pass or complete the owner-signature gate/);
  assert.doesNotMatch(f.writes[2].body, /No changes/);
});

test('production Plan uses scoped OIDC tokens, live state and trusted helper files, never PAT or raw Plan artifact', () => {
  assert.match(workflow, /pull_request_target:\n    branches: \[main\]/);
  assert.match(workflow, /queue: max/);
  assert.match(workflow, /matrix:\n        module: \[github-org, dotgithub\]/);
  assert.doesNotMatch(workflow, /TF_TOKEN_GITHUB|private-key:|upload-artifact|tofu apply/);
  assert.match(workflow, /permission-members: read/);
  assert.match(workflow, /access: 'read'/);
  assert.match(workflow, /run-id: \$\{\{ steps\.state\.outputs\.run_id \}\}/);
  assert.match(workflow, /EXPECTED_RUN_ID: \$\{\{ steps\.state\.outputs\.run_id \}\}/);
  assert.match(workflow, /requireExpected: true/);
  assert.match(workflow, /bash \.\.\/trusted\/\.github\/scripts\/opentofu-oidc-live-plan\.sh/);
  assert.match(workflow, /FRESHNESS: \$\{\{ steps\.freshness\.outcome \}\}/);
  assert.ok(workflow.indexOf('name: Authorize signed owner head') < workflow.indexOf('name: Recheck signed owner head'));
  assert.ok(workflow.indexOf('name: Recheck signed owner head') < workflow.indexOf('name: Checkout exact authorized head'));
  assert.match(workflow, /name: Checkout exact authorized head[\s\S]*?persist-credentials: false/);
  assert.match(workflow, /git -C proposed rev-parse HEAD/);
  assert.ok(workflow.indexOf('name: Verify signed owner and recorded state before publication') < workflow.indexOf('name: Publish sanitized Plan result'));
  assert.match(workflow, /if: always\(\) && steps\.variables\.outputs\.token != ''/);
});
