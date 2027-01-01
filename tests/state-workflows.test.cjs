const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');

const workflow = name => readFileSync(join(__dirname, '..', '.github', 'workflows', name + '.yml'), 'utf8').replace(/\r\n/g, '\n');
const seed = workflow('seed-state');
const apply = workflow('terraform-apply');
const backup = workflow('terraform-state-backup');
const plan = workflow('terraform-plan');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

// Execute the actual github-script source with mocked API calls. This
// deliberately fails if a workflow step is renamed or its block is missing.
function stepBlock(yaml, name) {
  const start = yaml.indexOf('      - name: ' + name + '\n');
  assert.notEqual(start, -1, name);
  return yaml.slice(start).split(/\n      - name: /)[0];
}
function stepScript(yaml, name) {
  const block = stepBlock(yaml, name);
  const marker = '          script: |\n';
  assert.ok(block.includes(marker), name);
  const lines = block.split(marker)[1].split('\n');
  const result = [];
  for (const line of lines) {
    if (line.startsWith('            ')) result.push(line.slice(12));
    else if (line === '') result.push('');
    else break;
  }
  return new AsyncFunction('github', 'context', 'core', 'process', 'require', result.join('\n'));
}
const context = { repo: { owner: 'synthetic', repo: 'test' }, runId: 222 };
const apiError = status => Object.assign(new Error('HTTP ' + status), { status });
const get = value => async () => ({ data: { value } });
const failApi = status => async () => { throw apiError(status); };
const ok = async () => ({});
const defaults = {
  STATE_RUN_ID_VARIABLE: 'TEST_STATE',
  QUEUED_RUN_ID: '101',
  START_FROM_EMPTY_STATE: 'false',
  EXPECTED_RECOVERY_SOURCE: '',
  SOURCE_RUN_ID: '111',
  STATE_ARTIFACT_NAME: 'test-artifact',
};

async function run(yaml, step, env, actions, issues = {}) {
  const outputs = {};
  await stepScript(yaml, step)(
    { rest: { actions, issues } },
    { ...context, sha: '1234567890', workflow: 'test' },
    { setOutput: (key, value) => { outputs[key] = value; }, warning: message => { outputs.warning = message; } },
    { env: { ...defaults, ...env } },
  );
  return outputs;
}

test('seed rejects mismatched local module state targets but preserves reusable caller inputs', async () => {
  const step = 'Validate local state target';
  const local = { repo: { owner: 'aletheia-works', repo: '.github' } };
  const check = (env, ctx = local) => stepScript(seed, step)({}, ctx, {}, { env });
  const org = { MODULE_DIR: 'infra/github-org', STATE_ARTIFACT_NAME: 'terraform-state', STATE_RUN_ID_VARIABLE: 'LATEST_APPLY_RUN_ID' };
  const dotgithub = { MODULE_DIR: 'infra/dotgithub', STATE_ARTIFACT_NAME: 'terraform-state-dotgithub', STATE_RUN_ID_VARIABLE: 'LATEST_APPLY_RUN_ID_DOTGITHUB' };
  const localApply = workflow('terraform-apply-oidc');
  const orgCaller = workflow('org-terraform-apply');
  const dotgithubCaller = workflow('dotgithub-terraform-apply');
  for (const caller of [orgCaller, dotgithubCaller]) assert.ok(caller.includes('uses: ./.github/workflows/terraform-apply-oidc.yml'));
  assert.ok(orgCaller.includes('module: github-org'));
  assert.match(localApply, /STATE_ARTIFACT_NAME: \$\{\{ steps\.auth_guard\.outputs\.artifact \}\}/);
  assert.match(localApply, /STATE_RUN_ID_VARIABLE: \$\{\{ steps\.auth_guard\.outputs\.pointer \}\}/);
  for (const [module, target, caller] of [['dotgithub', dotgithub, 'dotgithub'], ['github-org', org, 'org']]) {
    const outputs = {};
    await stepScript(localApply, 'Validate Apply authentication')({}, { ...local, ref: 'refs/heads/main', eventName: 'push' }, { setOutput: (k,v) => outputs[k]=v }, { env: { APPLY_MODULE: module, GITHUB_RUN_ATTEMPT: '1', GITHUB_WORKFLOW_REF: 'aletheia-works/.github/.github/workflows/' + caller + '-terraform-apply.yml@refs/heads/main' } });
    assert.equal(outputs.module_dir, target.MODULE_DIR);
    assert.equal(outputs.artifact, target.STATE_ARTIFACT_NAME);
    assert.equal(outputs.pointer, target.STATE_RUN_ID_VARIABLE);
  }
  await check(org);
  await check(dotgithub);
  for (const env of [
    { ...org, MODULE_DIR: dotgithub.MODULE_DIR },
    { ...dotgithub, STATE_ARTIFACT_NAME: org.STATE_ARTIFACT_NAME },
    { ...dotgithub, STATE_RUN_ID_VARIABLE: org.STATE_RUN_ID_VARIABLE },
    { ...dotgithub, MODULE_DIR: 'infra/unknown' },
  ]) await assert.rejects(() => check(env), /must match the module README/);
  const external = { MODULE_DIR: 'infra/github', STATE_ARTIFACT_NAME: 'custom-state', STATE_RUN_ID_VARIABLE: 'CUSTOM_POINTER' };
  await check(external, context);
  await check(external, { repo: { owner: 'aletheia-works', repo: 'vivarium' } });
  await check(external, { repo: { owner: 'synthetic', repo: '.github' } });
  assert.ok(seed.indexOf('      - name: Validate local state target') < seed.indexOf('      - name: Guard unresolved apply'));
  const block = stepBlock(seed, step);
  assert.match(block, /MODULE_DIR: \$\{\{ inputs\.working_directory \}\}/);
  assert.match(block, /STATE_ARTIFACT_NAME: \$\{\{ inputs\.state_artifact_name \}\}/);
  assert.match(block, /STATE_RUN_ID_VARIABLE: \$\{\{ inputs\.state_run_id_variable \}\}/);
});

const source = 'Resolve recorded state';
const expectSource = async (env, api, expected) =>
  assert.deepEqual(await run(seed, source, env, api), expected);
const rejectSource = (env, api, pattern) =>
  assert.rejects(() => run(seed, source, env, api), pattern);

test('seed resolves the live source, not queued state', () =>
  expectSource({}, { getRepoVariable: get('111') }, { run_id: '111', download_run_id: '111' }));
test('seed supports true first import only after confirming read access', () =>
  expectSource({ QUEUED_RUN_ID: '' }, { getRepoVariable: failApi(404), listRepoVariables: ok }, { run_id: '', download_run_id: '' }));
test('seed rejects same-run state, invalid ID, missing value, and unreadable pointer', async () => {
  await rejectSource({}, { getRepoVariable: get('222') }, /already published/);
  await rejectSource({}, { getRepoVariable: get('bad') }, /not a valid run ID.*disable and drain.*module README/);
  await rejectSource({}, { getRepoVariable: get('') }, /empty or invalid/);
  await rejectSource({}, { getRepoVariable: failApi(404) }, /repository variable/);
  await rejectSource({ QUEUED_RUN_ID: '' }, { getRepoVariable: failApi(404), listRepoVariables: failApi(403) }, /403/);
  await rejectSource({}, { getRepoVariable: failApi(500) }, /500/);
});
test('recovery requires both inputs', async () => {
  await rejectSource({ START_FROM_EMPTY_STATE: 'true' }, { getRepoVariable: get('111') }, /requires both/);
  await rejectSource({ EXPECTED_RECOVERY_SOURCE: '111' }, { getRepoVariable: get('111') }, /requires both/);
});
test('recovery applies only to the exact lost source, not a later import', async () => {
  const env = { START_FROM_EMPTY_STATE: 'true', EXPECTED_RECOVERY_SOURCE: '111' };
  await expectSource(env, { getRepoVariable: get('111') }, { run_id: '111', download_run_id: '111' });
  await rejectSource(env, { getRepoVariable: get('333') }, /no longer matches/);
  await rejectSource({ ...env, QUEUED_RUN_ID: '' }, { getRepoVariable: failApi(404), listRepoVariables: ok }, /no longer matches/);
});
test('malformed recorded ID can be recovered only with exact confirmation', () =>
  expectSource({ START_FROM_EMPTY_STATE: 'true', EXPECTED_RECOVERY_SOURCE: 'bad' }, { getRepoVariable: get('bad') }, { run_id: 'bad', download_run_id: '' }));
test('same-run recovery still cannot replace state', () =>
  rejectSource({ START_FROM_EMPTY_STATE: 'true', EXPECTED_RECOVERY_SOURCE: '222' }, { getRepoVariable: get('222') }, /already published/));

for (const [name, yaml] of [['seed', seed], ['apply', apply], ['backup', backup]]) {
  test(name + ' requires a fresh artifact and propagates lookup errors', async () => {
    const step = 'Require a new state artifact';
    await run(yaml, step, {}, { listWorkflowRunArtifacts: async args => {
      assert.equal(args.name, 'test-artifact');
      assert.equal(args.run_id, 222);
      return { data: { total_count: 0 } };
    } });
    await assert.rejects(() => run(yaml, step, {}, { listWorkflowRunArtifacts: async () => ({ data: { total_count: 1 } }) }), /already has/);
    await assert.rejects(() => run(yaml, step, {}, { listWorkflowRunArtifacts: failApi(500) }), /500/);
  });
}
test('apply reads live source and refuses stale/invalid pointer conditions', async () => {
  assert.deepEqual(await run(apply, source, {}, { getRepoVariable: get('111') }), { run_id: '111' });
  assert.deepEqual(await run(apply, source, { QUEUED_RUN_ID: '' }, { getRepoVariable: failApi(404), listRepoVariables: ok }), { run_id: '' });
  await assert.rejects(() => run(apply, source, {}, { getRepoVariable: get('222') }), /already recorded/);
  await assert.rejects(() => run(apply, source, {}, { getRepoVariable: get('bad') }), /invalid/);
  await assert.rejects(() => run(apply, source, {}, { getRepoVariable: failApi(404) }), /not a readable/);
  await assert.rejects(() => run(apply, source, { QUEUED_RUN_ID: '' }, { getRepoVariable: failApi(404), listRepoVariables: failApi(403) }), /403/);
});

for (const [name, yaml, step] of [
  ['seed', seed, 'Point run-id variable at this run'],
  ['apply', apply, 'Update latest apply run ID'],
]) {
  test(name + ' updates only the correct pointer if it still matches the source', async () => {
    let calls = [];
    const updateRepoVariable = async a => calls.push(['update', a.name, a.value]);
    const createRepoVariable = async a => calls.push(['create', a.name, a.value]);
    const pointer = sourceGetter => async args => {
      if (name === 'apply' && args.name === 'TEST_STATE_PENDING_APPLY') return { data: { value: '222' } };
      assert.equal(args.name, 'TEST_STATE');
      return sourceGetter(args);
    };
    await run(yaml, step, {}, { getRepoVariable: pointer(get('111')), updateRepoVariable, createRepoVariable });
    assert.deepEqual(calls, [['update', 'TEST_STATE', '222']]);
    calls = [];
    await run(yaml, step, { SOURCE_RUN_ID: '' }, { getRepoVariable: pointer(failApi(404)), updateRepoVariable, createRepoVariable });
    assert.deepEqual(calls, [['create', 'TEST_STATE', '222']]);
    calls = [];
    await assert.rejects(() => run(yaml, step, {}, { getRepoVariable: pointer(get('123')), updateRepoVariable, createRepoVariable }), /changed/);
    await assert.rejects(() => run(yaml, step, {}, { getRepoVariable: pointer(failApi(404)), updateRepoVariable, createRepoVariable }), /404/);
    await assert.rejects(() => run(yaml, step, { SOURCE_RUN_ID: '' }, { getRepoVariable: pointer(failApi(404)), createRepoVariable: failApi(500), updateRepoVariable }), /500/);
    assert.deepEqual(calls, []);
  });
}

for (const [name, yaml] of [['seed', seed], ['apply', apply], ['plan', plan]]) {
  test(name + ' blocks unresolved applies and does not confuse permission denial with absence', async () => {
    const step = 'Guard unresolved apply';
    const absent = async args => {
      assert.equal(args.name, 'TEST_STATE_PENDING_APPLY');
      throw apiError(404);
    };
    await run(yaml, step, {}, { getRepoVariable: absent, listRepoVariables: ok });
    await assert.rejects(() => run(yaml, step, {}, { getRepoVariable: get('222') }), /unresolved apply.*disable and drain.*module README/);
    await assert.rejects(() => run(yaml, step, {}, { getRepoVariable: absent, listRepoVariables: failApi(403) }), /403/);
    await assert.rejects(() => run(yaml, step, {}, { getRepoVariable: failApi(500) }), /500/);
  });
}
test('backup renews the recorded state without changing the pending marker', async () => {
  const step = 'Warn about unresolved apply';
  const named = (name, fn) => async args => {
    assert.equal(args.name, name);
    return fn(args);
  };
  const pending = fn => named('TEST_STATE_PENDING_APPLY', fn);
  const pointer = fn => named('TEST_STATE', fn);
  const absent = pending(failApi(404));
  assert.deepEqual(await run(backup, step, {}, { getRepoVariable: absent, listRepoVariables: ok }), {});
  const warned = await run(backup, step, {}, { getRepoVariable: pending(get('222')) });
  assert.equal(warned.pending, 'true');
  assert.match(warned.warning, /marker is left intact.*expires after at most 90 days.*not renewed.*disable and drain/);
  await assert.rejects(() => run(backup, step, {}, { getRepoVariable: absent, listRepoVariables: failApi(403) }), /403/);
  await assert.rejects(() => run(backup, step, {}, { getRepoVariable: failApi(500) }), /500/);
  const resolve = 'Resolve the run holding the state';
  assert.deepEqual(await run(backup, resolve, {}, { getRepoVariable: pointer(get('333')) }), { run_id: '333' });
  await assert.rejects(() => run(backup, resolve, {}, { getRepoVariable: pointer(get('222')) }), /already recorded/);
  await assert.rejects(() => run(backup, resolve, {}, { getRepoVariable: pointer(get('bad')) }), /valid run ID.*disable and drain.*Reconcile any pending apply first/);
  await assert.rejects(() => run(backup, resolve, { QUEUED_RUN_ID: '' }, { getRepoVariable: pointer(failApi(404)), listRepoVariables: ok }), /TEST_STATE is unset.*disable and drain.*Reconcile any pending apply first/);
  await assert.rejects(() => run(backup, resolve, {}, { getRepoVariable: pointer(failApi(404)), listRepoVariables: ok }), /not a readable repository variable/);
  await assert.rejects(() => run(backup, resolve, { QUEUED_RUN_ID: '' }, { getRepoVariable: pointer(failApi(404)), listRepoVariables: failApi(403) }), /403/);
  await assert.rejects(() => run(backup, resolve, {}, { getRepoVariable: pointer(failApi(500)) }), /500/);
  let updates = [];
  const publish = 'Point the run-id variable at this run';
  const updateRepoVariable = async args => updates.push(args);
  await run(backup, publish, { VARIABLE: 'TEST_STATE' }, { getRepoVariable: get('111'), updateRepoVariable });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].name, 'TEST_STATE');
  assert.equal(updates[0].value, '222');
  await run(backup, publish, { VARIABLE: 'TEST_STATE' }, { getRepoVariable: get('333'), updateRepoVariable });
  assert.equal(updates.length, 1);
});
test('backup recovery advice does not recommend empty-state seed while an apply is pending', () => {
  const body = stepBlock(backup, 'Report the missing artifact and stop')
    .split('        run: |\n')[1].split('\n')
    .filter(line => line.startsWith('          '))
    .map(line => line.slice(10)).join('\n');
  assert.ok(body);
  for (const pending of ['true', '']) {
    const result = spawnSync('bash', ['-s'], {
      input: body,
      encoding: 'utf8',
      env: { ...process.env, ARTIFACT: 'test-artifact', RUN_ID: '111',
        LABEL: '', MODULE_DIR: 'infra/test', PENDING_APPLY: pending },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    if (pending) {
      assert.match(result.stdout, /test-artifact artifact for run 111.*Retry if transient.*Reconcile the marker first/);
      assert.doesNotMatch(result.stdout, /start_from_empty_state=true/);
    } else {
      assert.match(result.stdout, /Retry if transient.*If confirmed lost.*disable and drain.*start_from_empty_state=true/);
    }
  }
});
test('plan explains that a marker may belong to an active run', async () => {
  await assert.rejects(() => run(plan, 'Guard unresolved apply', {}, { getRepoVariable: get('333') }), /run 333.*still active.*Never clear/);
});
test('apply marks pending before mutation and cannot overwrite a prior marker', async () => {
  let written;
  await run(apply, 'Mark apply pending', {}, { createRepoVariable: async args => { written = args; } });
  assert.equal(written.name, 'TEST_STATE_PENDING_APPLY');
  assert.equal(written.value, '222');
  await assert.rejects(() => run(apply, 'Mark apply pending', {}, { createRepoVariable: failApi(409) }), /409/);
});
test('apply cannot publish without owning its pending marker', async () => {
  await assert.rejects(() => run(apply, 'Update latest apply run ID', {}, { getRepoVariable: get('333') }), /marker changed/);
});
test('pending marker clears only after both pointer and marker match this run', async () => {
  const step = 'Clear reconciled apply marker';
  let deleted = [];
  const deleteRepoVariable = async args => deleted.push(args.name);
  await run(apply, step, {}, { getRepoVariable: get('222'), deleteRepoVariable });
  assert.deepEqual(deleted, ['TEST_STATE_PENDING_APPLY']);
  deleted = [];
  const pointerOld = async args => ({ data: { value: args.name === 'TEST_STATE' ? '111' : '222' } });
  await assert.rejects(() => run(apply, step, {}, { getRepoVariable: pointerOld, deleteRepoVariable }), /changed/);
  const markerOld = async args => ({ data: { value: args.name === 'TEST_STATE' ? '222' : '111' } });
  await assert.rejects(() => run(apply, step, {}, { getRepoVariable: markerOld, deleteRepoVariable }), /changed/);
  assert.deepEqual(deleted, []);
});
test('marker deletion retry accepts only verified readable absence', async () => {
  const step = 'Clear reconciled apply marker';
  let markerReads = 0;
  const getRepoVariable = async args => {
    if (args.name === 'TEST_STATE') return { data: { value: '222' } };
    if (++markerReads === 1) return { data: { value: '222' } };
    throw apiError(404);
  };
  await run(apply, step, {}, { getRepoVariable, deleteRepoVariable: failApi(404), listRepoVariables: ok });
  assert.equal(markerReads, 2);
  await assert.rejects(() => run(apply, step, {}, { getRepoVariable: get('222'), deleteRepoVariable: failApi(404), listRepoVariables: ok }), /still exists/);
  await assert.rejects(() => run(apply, step, {}, { getRepoVariable: get('222'), deleteRepoVariable: failApi(404), listRepoVariables: failApi(403) }), /403/);
});
test('failure alert distinguishes blocked apply and early cancellation', async () => {
  const issues = [];
  const api = { listForRepo: async () => ({ data: [] }), create: async item => issues.push(item) };
  await run(apply, 'Notify on failure', { WORKING_DIRECTORY: 'infra/test', PENDING_VARIABLE: 'TEST_STATE', PENDING_RUN_ID: '333', APPLY_OUTCOME: 'skipped', MARK_PENDING: 'skipped' }, {}, api);
  assert.match(issues[0].body, /blocked before mutation/);
  assert.match(issues[0].body, /inspect run 333.*TEST_STATE_PENDING_APPLY/);
  await run(apply, 'Notify on failure', { WORKING_DIRECTORY: 'infra/test', PENDING_VARIABLE: 'TEST_STATE', APPLY_OUTCOME: 'skipped', MARK_PENDING: 'success', CLEAR_PENDING: 'skipped' }, {}, api);
  assert.match(issues[1].body, /did not start/);
  assert.match(issues[1].body, /inspect run 222.*TEST_STATE_PENDING_APPLY/);
  for (const [index, markOutcome] of ['failure', 'cancelled'].entries()) {
    await run(apply, 'Notify on failure', { WORKING_DIRECTORY: 'infra/test', PENDING_VARIABLE: 'TEST_STATE', APPLY_OUTCOME: 'skipped', MARK_PENDING: markOutcome, CLEAR_PENDING: 'skipped' }, {}, api);
    const body = issues[2 + index].body;
    assert.match(body, /TEST_STATE_PENDING_APPLY.*did not complete.*apply did not start.*token permissions or API errors.*verify whether the marker exists/);
    assert.doesNotMatch(body, /owner must inspect run .*reconcile state before clearing/);
  }
});
test('failure alert distinguishes uncertain marker clearance from confirmed marker persistence', async () => {
  const issues = [];
  const api = { listForRepo: async () => ({ data: [] }), create: async item => issues.push(item) };
  for (const outcome of ['failure', 'cancelled']) {
    await run(apply, 'Notify on failure', { WORKING_DIRECTORY: 'infra/test', PENDING_VARIABLE: 'TEST_STATE', APPLY_OUTCOME: 'success', MARK_PENDING: 'success', CLEAR_PENDING: outcome }, {}, api);
    assert.match(issues.at(-1).body, /marker clearance attempt did not complete.*verify the recorded pointer.*still exists and which run it names.*if absent, verify the published artifact/);
    assert.doesNotMatch(issues.at(-1).body, /must inspect run .*reconcile state before clearing/);
  }
});

test('workflow ordering and state-publication gates fail closed', () => {
  assert.equal((seed.match(/      expected_recovery_source:/g) || []).length, 2);
  assert.match(seed, /if: steps\.source\.outputs\.download_run_id != ''/);
  assert.match(seed, /run-id: \$\{\{ steps\.source\.outputs\.download_run_id \}\}/);
  assert.ok(apply.indexOf('      - name: Require a new state artifact') < apply.indexOf('      - name: Tofu Apply'));
  assert.match(apply, /run-id: \$\{\{ steps\.source\.outputs\.run_id \}\}/);
  assert.match(apply, /if: always\(\) && steps\.encrypted_state\.outcome == 'success'/);
  assert.match(apply, /if: always\(\) && steps\.apply\.outcome == 'success' && steps\.upload\.outcome == 'success'/);
  assert.ok(apply.indexOf('      - name: Mark apply pending') < apply.indexOf('      - name: Tofu Apply'));
  assert.match(stepBlock(apply, 'Clear reconciled apply marker'), /^        if: always\(\) && steps\.apply\.outcome == 'success' && steps\.publish_pointer\.outcome == 'success'$/m);
  assert.match(stepBlock(apply, 'Auto-close resolved failure issue'), /^        if: always\(\) && steps\.apply\.outcome == 'success' && steps\.publish_pointer\.outcome == 'success' && steps\.clear_pending\.outcome == 'success'$/m);
  assert.match(stepBlock(backup, 'Warn about unresolved apply'), /^        id: pending_guard$/m);
  assert.match(stepBlock(backup, 'Resolve the run holding the state'), /QUEUED_RUN_ID: \$\{\{ vars\[inputs\.state_run_id_variable\] \}\}/);
  for (const yaml of [seed, apply, plan]) {
    assert.match(stepBlock(yaml, 'Require the recorded state'), /disable and drain the module apply and backup callers before recovery imports; follow the module README/);
  }
  const lost = stepBlock(backup, 'Report the missing artifact and stop');
  assert.match(lost, /disable and drain the module apply and backup callers before recovery imports; follow the module README/);
  assert.match(lost, /PENDING_APPLY: \$\{\{ steps\.pending_guard\.outputs\.pending \}\}/);
  assert.match(lost, /if \[ "\$PENDING_APPLY" = true \]; then[\s\S]*?Reconcile the marker first[\s\S]*?exit 1\n +fi/);
  assert.match(apply, /contains\(fromJSON\('\["success", "failure", "cancelled"\]'\), steps\.mark_pending\.outcome\) && steps\.clear_pending\.outcome != 'success'/);
  for (const name of ['terraform-plan', 'org-terraform-plan', 'dotgithub-terraform-plan']) {
    assert.equal(workflow('test-state-workflows').split('".github/workflows/' + name + '.yml"').length - 1, 2);
  }
  assert.match(apply, /steps\.artifact_guard\.outputs\.artifact_exists != 'true'/);

  for (const yaml of [seed, apply, backup]) {
    assert.match(yaml, /overwrite: false/);
    assert.doesNotMatch(yaml, /overwrite: true/);
    assert.match(yaml, /if-no-files-found: error/);
    assert.match(yaml, /encrypted_data/);
    assert.match(yaml, /encryption_version/);
  }
});

// Test the real jq filters using only synthetic state envelopes.
for (const [name, yaml] of [['seed', seed], ['apply', apply], ['backup', backup]]) {
  test(name + ' refuses plaintext, malformed and mixed state envelopes', () => {
    const match = yaml.match(/jq -es '([\s\S]*?)' [^\n]+terraform\.tfstate/);
    // Paths differ by workflow; the script's single-quoted filter is the same.
    const filter = match?.[1] || yaml.match(/jq -es '([\s\S]*?)' terraform\.tfstate/)?.[1];
    assert.ok(filter, name + ' encryption guard not found');
    const envelope = { encryption_version: 'v0', encrypted_data: 'aGVsbG8=', meta: {} };
    const samples = [
      [JSON.stringify(envelope), true],
      [JSON.stringify({ version: 4, resources: [] }), false],
      [JSON.stringify({ ...envelope, resources: [] }), false],
      [JSON.stringify({ ...envelope, outputs: {} }), false],
      [JSON.stringify({ ...envelope, encrypted_data: '' }), false],
      [JSON.stringify({ ...envelope, encryption_version: '' }), false],
      [JSON.stringify({ ...envelope, meta: [] }), false],
      ['{}', false],
      ['null', false],
      ['[]', false],
      ['invalid', false],
      ['', false],
      [JSON.stringify(envelope) + '\n' + JSON.stringify(envelope), false],
    ];
    for (const [input, expected] of samples) {
      const result = spawnSync('jq', ['-es', filter], { input, encoding: 'utf8' });
      assert.ifError(result.error);
      assert.equal(result.status === 0, expected, name + ': ' + input);
    }
  });
}

test('plan comment identifies the actual PR head, not pull_request_target base SHA', async () => {
  const head = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  const env = {
    PLAN_OUTPUT_PATH: 'plan_output.txt',
    WORKING_DIRECTORY: 'infra/test',
    FMT_STATUS: 'success',
    VALIDATE_STATUS: 'success',
    PLAN_STATUS: 'success',
  };
  assert.match(stepBlock(plan, 'Checkout'), /ref: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/);
  let posted;
  const issues = {
    listComments: async () => ({ data: [] }),
    createComment: async data => { posted = data; },
  };
  await stepScript(plan, 'Post Plan to PR')(
    { rest: { issues } },
    { ...context, sha: base, actor: 'synthetic', issue: { number: 1 },
      payload: { pull_request: { head: { sha: head } } } },
    {}, { env },
    name => {
      assert.equal(name, 'fs');
      return { readFileSync: () => 'No changes.' };
    },
  );
  assert.ok(posted.body.includes('Planned head: ' + head));
  assert.ok(!posted.body.includes(base.slice(0, 7)));
});

const oidcBackup = workflow('terraform-state-backup-oidc');

test('backup OIDC authentication binds each trusted main caller to its own state and Apply provenance', async () => {
  const step = stepScript(oidcBackup, 'Validate backup authentication');
  const trusted = {
    repo: { owner: 'aletheia-works', repo: '.github' },
    eventName: 'workflow_dispatch', ref: 'refs/heads/main', payload: {},
  };
  const targets = [
    {
      GITHUB_WORKFLOW_REF: 'aletheia-works/.github/.github/workflows/org-terraform-state-backup.yml@refs/heads/main',
      MODULE_DIR: 'infra/github-org', STATE_ARTIFACT_NAME: 'terraform-state',
      STATE_RUN_ID_VARIABLE: 'LATEST_APPLY_RUN_ID',
      apply: '.github/workflows/org-terraform-apply.yml',
    },
    {
      GITHUB_WORKFLOW_REF: 'aletheia-works/.github/.github/workflows/dotgithub-terraform-state-backup.yml@refs/heads/main',
      MODULE_DIR: 'infra/dotgithub', STATE_ARTIFACT_NAME: 'terraform-state-dotgithub',
      STATE_RUN_ID_VARIABLE: 'LATEST_APPLY_RUN_ID_DOTGITHUB',
      apply: '.github/workflows/dotgithub-terraform-apply.yml',
    },
  ];
  for (const [index, target] of targets.entries()) {
    const other = targets[1 - index];
    const applyRun = {
      conclusion: 'success', head_repository: { full_name: 'aletheia-works/.github' },
      head_branch: 'main', path: target.apply, event: 'push',
    };
    const check = (env, ctx = trusted) => step({}, ctx, {}, { env: { ...target, ...env } });
    const afterApply = (run = applyRun) => check({}, {
      ...trusted, eventName: 'workflow_run', payload: { workflow_run: run },
    });
    await check({});
    await check({}, { ...trusted, eventName: 'schedule' });
    await afterApply();
    await afterApply({ ...applyRun, event: 'workflow_dispatch' });
    for (const field of ['MODULE_DIR', 'STATE_ARTIFACT_NAME', 'STATE_RUN_ID_VARIABLE']) {
      await assert.rejects(() => check({ [field]: other[field] }), /Unexpected OIDC state target/);
    }
    await assert.rejects(() => check({ GITHUB_WORKFLOW_REF: other.GITHUB_WORKFLOW_REF }), /Unexpected OIDC state target/);
    await assert.rejects(() => check({}, { ...trusted, eventName: 'pull_request_target' }), /Unexpected OIDC backup event/);
    await assert.rejects(() => check({}, { ...trusted, eventName: 'push' }), /Unexpected OIDC backup event/);
    await assert.rejects(() => check({}, { ...trusted, ref: 'refs/heads/feature' }), /trusted main-only/);
    await assert.rejects(() => check({}, { ...trusted, repo: { owner: 'fork', repo: '.github' } }), /trusted main-only/);
    await assert.rejects(() => check({ GITHUB_WORKFLOW_REF: 'aletheia-works/.github/.github/workflows/opentofu.yml@refs/heads/main' }), /trusted main-only/);
    await assert.rejects(() => check({ GITHUB_WORKFLOW_REF: '__proto__' }), /trusted main-only/);
    for (const run of [
      { ...applyRun, conclusion: 'failure' },
      { ...applyRun, conclusion: 'cancelled' },
      { ...applyRun, head_repository: { full_name: 'fork/.github' } },
      { ...applyRun, head_branch: 'feature' },
      { ...applyRun, path: other.apply },
      { ...applyRun, event: 'pull_request_target' },
      { ...applyRun, event: 'workflow_run' },
      {},
    ]) {
      await assert.rejects(() => afterApply(run), /Unexpected OIDC backup event or apply provenance/);
    }
    await assert.rejects(() => check({}, { ...trusted, eventName: 'workflow_run' }), /Unexpected OIDC backup event/);
  }
});

test('both existing local callers own all backup events without PAT fallback; the legacy cap stays intact', () => {
  for (const [caller, module, artifact, variable] of [
    ['org', 'github-org', 'terraform-state', 'LATEST_APPLY_RUN_ID'],
    ['dotgithub', 'dotgithub', 'terraform-state-dotgithub', 'LATEST_APPLY_RUN_ID_DOTGITHUB'],
  ]) {
    const entry = workflow(caller + '-terraform-state-backup');
    assert.match(entry, /github\.repository == 'aletheia-works\/\.github'/);
    assert.match(entry, /github\.ref == 'refs\/heads\/main'/);
    assert.match(entry, /contains\(fromJSON\('\["schedule", "workflow_dispatch"\]'\), github\.event_name\)/);
    assert.match(entry, /github\.event\.workflow_run\.conclusion == 'success'/);
    assert.match(entry, /github\.event\.workflow_run\.head_repository\.full_name == github\.repository/);
    assert.match(entry, /github\.event\.workflow_run\.head_branch == 'main'/);
    assert.ok(entry.includes("github.event.workflow_run.path == '.github/workflows/" + caller + "-terraform-apply.yml'"));
    assert.match(entry, /permissions:\s+contents: read\s+actions: write\s+id-token: write/);
    assert.match(entry, /uses: \.\/\.github\/workflows\/terraform-state-backup-oidc\.yml/);
    assert.ok(entry.includes('working_directory: infra/' + module));
    assert.ok(entry.includes('state_artifact_name: ' + artifact + '\n'));
    assert.ok(entry.includes('state_run_id_variable: ' + variable + '\n'));
    assert.doesNotMatch(entry, /secrets:|TF_TOKEN_GITHUB|use_oidc|terraform-state-backup\.yml/);
  }
  assert.doesNotMatch(workflow('opentofu'), /terraform-state-backup|backup-github-org|backup-dotgithub/);
  assert.match(backup, /\npermissions:\n  contents: read\n  actions: write/);
  assert.doesNotMatch(backup, /id-token: write|use_oidc/);
  assert.match(oidcBackup, /\n    permissions:\n      contents: read\n      actions: write\n      id-token: write/);
  assert.match(oidcBackup, /if: always\(\) && steps\.oidc\.outputs\.token != ''/);
  assert.match(oidcBackup, /mintVariablesToken/);
  assert.match(oidcBackup, /revokeVariablesToken/);
  assert.doesNotMatch(oidcBackup, /TF_TOKEN_GITHUB/);
  assert.match(oidcBackup, /inputs\.state_run_id_variable == 'LATEST_APPLY_RUN_ID' && vars\.LATEST_APPLY_RUN_ID\).*inputs\.state_run_id_variable == 'LATEST_APPLY_RUN_ID_DOTGITHUB' && vars\.LATEST_APPLY_RUN_ID_DOTGITHUB\)/);
});

test('OIDC and legacy backup retain identical state guards and artifact handling', () => {
  for (const yaml of [backup, oidcBackup]) {
    assert.match(yaml, /group: \$\{\{ inputs\.state_artifact_name \}\}\s+cancel-in-progress: false/);
  }
  for (const step of [
    'Warn about unresolved apply', 'Require a new state artifact',
    'Resolve the run holding the state', 'Point the run-id variable at this run',
  ]) {
    assert.equal(stepScript(oidcBackup, step).toString(), stepScript(backup, step).toString(), step);
  }
  for (const step of [
    'Download state artifact', 'Report the missing artifact and stop',
    'Verify the state is usable', 'Renew the state artifact',
  ]) {
    assert.equal(stepBlock(oidcBackup, step), stepBlock(backup, step), step);
  }
});

const oidcApply = workflow('terraform-apply-oidc');
test('dotgithub caller enables normal OIDC Apply only on trusted main', () => {
  const caller = workflow('dotgithub-terraform-apply');
  assert.match(caller, /^name: Dotgithub Terraform Apply$/m);
  assert.match(caller, /push:\n    branches:\n      - main/);
  assert.match(caller, /workflow_dispatch:/);
  assert.match(caller, /github\.repository == 'aletheia-works\/\.github' && github\.ref == 'refs\/heads\/main' && contains\(fromJSON\('\["push", "workflow_dispatch"\]'\), github\.event_name\)/);
  assert.match(caller, /permissions:\n      contents: read\n      actions: write\n      issues: write\n      id-token: write/);
  assert.match(caller, /uses: \.\/\.github\/workflows\/terraform-apply-oidc\.yml\n    with:\n      require_no_changes: false/);
  assert.match(caller, /secrets:\n      TF_STATE_PASSPHRASE: \$\{\{ secrets\.TF_STATE_PASSPHRASE \}\}/);
  assert.doesNotMatch(caller, /TF_TOKEN_GITHUB|private-key:|pull_request_target:|workflows\/terraform-apply\.yml'/);
  const backupCaller = workflow('dotgithub-terraform-state-backup');
  assert.match(backupCaller, /- "Dotgithub Terraform Apply"/);
  assert.match(backupCaller, /github\.event\.workflow_run\.path == '\.github\/workflows\/dotgithub-terraform-apply\.yml'/);
});


test('both PR Plans cover every automatic Apply trigger', () => {
  const paths = yaml => [...yaml.matchAll(/^      - '([^']+)'$/gm)].map(m => m[1]);
  for (const module of ['dotgithub', 'org']) {
    const caller = workflow(module + '-terraform-apply');
    const planCaller = workflow(module + '-terraform-plan');
    for (const path of paths(caller)) {
      if (path !== 'main') assert.ok(paths(planCaller).includes(path), path);
    }
  }
});

test('OIDC Apply verifies all effective inputs despite unrelated main advancement', async () => {
  const ctx = { ...context, repo: { owner: 'aletheia-works', repo: '.github' }, sha: 'a'.repeat(40) };
  const tip = 'b'.repeat(40);
  for (const [module, caller] of [['dotgithub', 'dotgithub'], ['github-org', 'org']]) {
    const dir = 'infra/' + module;
    const callerPath = '.github/workflows/' + caller + '-terraform-apply.yml';
    const paths = [...workflow(caller + '-terraform-apply').matchAll(/^      - '([^']+)'$/gm)]
      .map(m => m[1]).filter(path => path !== 'main').map(path => path.replace(/\/\*\*$/, ''));
    const entries = paths.map(path => ({
      path, type: path === dir ? 'tree' : 'blob',
      mode: path === dir ? '040000' : '100644', sha: 'c'.repeat(40),
    }));
    const names = ['Verify current main before minting tokens', 'Verify current main before marking Apply pending'];
    for (const name of names) {
      const block = stepBlock(oidcApply, name);
      assert.match(block, /MODULE_DIR: \$\{\{ steps\.auth_guard\.outputs\.module_dir \}\}/);
      assert.match(block, /CALLER_PATH: \$\{\{ steps\.auth_guard\.outputs\.caller_path \}\}/);
      const outputs = {};
      const check = (git, core = { setOutput: (k, v) => outputs[k] = v, notice() {} }) =>
        stepScript(oidcApply, name)({ rest: { git } }, ctx, core, { env: { MODULE_DIR: dir, CALLER_PATH: callerPath } });
      await check({ getRef: async params => {
        assert.deepEqual(params, { ...ctx.repo, ref: 'heads/main' });
        return { data: { object: { sha: ctx.sha } } };
      }});
      const git = current => ({
        getRef: async () => ({ data: { object: { sha: tip } } }),
        getCommit: async ({ commit_sha }) => ({ data: { tree: { sha: commit_sha } } }),
        getTree: async ({ tree_sha, recursive }) => {
          assert.equal(recursive, 'true');
          return { data: { tree: tree_sha === ctx.sha ? entries : current, truncated: false } };
        },
      });
      await check(git([...entries, { path: 'unrelated.md', type: 'blob', sha: tip, mode: '100644' }]));
      for (const path of paths) {
        await assert.rejects(() => check(git(entries.map(e => e.path === path ? { ...e, sha: tip } : e))), /inputs changed on main/);
        assert.equal(outputs.superseded, 'true');
      }
      await assert.rejects(() => check(git(entries.map(e => e.path === paths[1] ? { ...e, mode: '100755' } : e))), /inputs changed/);
      await assert.rejects(() => check(git(entries.slice(1))), /tree entry/);
      await assert.rejects(() => check(git(entries.map(e => e.path === paths[1] ? { ...e, mode: '120000' } : e))), /tree entry/);
      await assert.rejects(() => check({ ...git(entries), getTree: async () => ({ data: { truncated: true } }) }), /truncated/);
      await assert.rejects(() => check({ ...git(entries), getRef: async () => ({ data: {} }) }), /SHA unavailable/);
      await assert.rejects(() => check({ ...git(entries), getCommit: failApi(503) }), /503/);
      await assert.rejects(() => check({ getRef: failApi(503) }), /503/);
    }
    assert.equal(stepScript(oidcApply, names[0]).toString(), stepScript(oidcApply, names[1]).toString());
    assert.ok(oidcApply.indexOf('      - name: ' + names[0]) < oidcApply.indexOf('      - name: Mint scoped Variables token'));
    assert.ok(oidcApply.indexOf('      - name: Prepare saved Plan') < oidcApply.indexOf('      - name: ' + names[1]));
    assert.ok(oidcApply.indexOf('      - name: ' + names[1]) < oidcApply.indexOf('      - name: Mark apply pending'));
  }
});

test('OIDC Apply failure notification distinguishes superseded preflight from pending recovery', async () => {
  const issues = [];
  const api = { listForRepo: async () => ({ data: [] }), create: async item => issues.push(item) };
  const env = { WORKING_DIRECTORY: 'infra/dotgithub', PENDING_VARIABLE: 'TEST_STATE', APPLY_OUTCOME: 'skipped', MARK_PENDING: 'skipped', PREFLIGHT_FAILED: 'true' };
  await run(oidcApply, 'Notify on failure', { ...env, SUPERSEDED: 'true' }, {}, api);
  assert.match(issues.at(-1).body, /inputs changed on main/);
  assert.match(issues.at(-1).body, /No mutation started.*verify the state pointer and pending marker.*fresh Apply on current main/);
  await run(oidcApply, 'Notify on failure', env, {}, api);
  assert.match(issues.at(-1).body, /current main inputs could not be verified/);
  await run(oidcApply, 'Notify on failure', { ...env, PENDING_RUN_ID: '333' }, {}, api);
  assert.match(issues.at(-1).body, /blocked before mutation/);
  assert.match(issues.at(-1).body, /inspect run 333.*TEST_STATE_PENDING_APPLY/);
  assert.doesNotMatch(issues.at(-1).body, /No mutation started/);
  for (const outcome of ['failure', 'cancelled']) {
    await run(oidcApply, 'Notify on failure', { ...env, PREFLIGHT_FAILED: 'false', MARK_PENDING: outcome }, {}, api);
    assert.match(issues.at(-1).body, /TEST_STATE_PENDING_APPLY.*did not complete.*apply did not start.*verify whether the marker exists/);
    await run(oidcApply, 'Notify on failure', { ...env, PREFLIGHT_FAILED: 'false', MARK_PENDING: 'success', APPLY_OUTCOME: 'success', CLEAR_PENDING: outcome }, {}, api);
    assert.match(issues.at(-1).body, /marker clearance attempt did not complete.*verify the recorded pointer/);
  }
  assert.match(stepBlock(oidcApply, 'Notify on failure'), /always\(\) && steps\.auth_guard\.outcome == 'success'/);
  assert.match(stepBlock(oidcApply, 'Remove private saved Plan'), /if: always\(\) && steps\.checkout\.outcome == 'success'/);
});

test('OIDC Apply authenticates only from its exact trusted main caller', async () => {
  const step = 'Validate Apply authentication';
  const trusted = {
    repo: { owner: 'aletheia-works', repo: '.github' },
    ref: 'refs/heads/main',
    eventName: 'push',
  };
  const env = { APPLY_MODULE: 'dotgithub', GITHUB_WORKFLOW_REF: 'aletheia-works/.github/.github/workflows/dotgithub-terraform-apply.yml@refs/heads/main', GITHUB_RUN_ATTEMPT: '1' };
  const outputs = {};
  const core = { setOutput: (k, v) => outputs[k] = v, notice() {} };
  const check = (ctx, e = env) => stepScript(oidcApply, step)({}, ctx, core, { env: e });
  await check(trusted);
  assert.equal(outputs.rerun, 'false');
  await check({ ...trusted, eventName: 'workflow_dispatch' });
  assert.equal(outputs.rerun, 'false');
  await check(trusted, { ...env, GITHUB_RUN_ATTEMPT: '2' });
  assert.equal(outputs.rerun, 'true');
  await assert.rejects(() => check(trusted, { ...env, GITHUB_RUN_ATTEMPT: undefined }), /Invalid Apply attempt/);
  await assert.rejects(() => check(trusted, { ...env, GITHUB_RUN_ATTEMPT: '0' }), /Invalid Apply attempt/);
  for (const ctx of [
    { ...trusted, repo: { owner: 'fork', repo: '.github' } },
    { ...trusted, repo: { owner: 'aletheia-works', repo: 'other' } },
    { ...trusted, ref: 'refs/heads/feature' },
    { ...trusted, eventName: 'pull_request_target' },
    { ...trusted, eventName: 'workflow_run' },
  ]) await assert.rejects(() => check(ctx), /trusted main entrypoint/);
  await assert.rejects(() => check(trusted, { ...env, GITHUB_WORKFLOW_REF: 'aletheia-works/.github/.github/workflows/org-terraform-apply.yml@refs/heads/main' }), /trusted main entrypoint/);
  const orgEnv = { ...env, APPLY_MODULE: 'github-org', GITHUB_WORKFLOW_REF: 'aletheia-works/.github/.github/workflows/org-terraform-apply.yml@refs/heads/main' };
  await check(trusted, orgEnv);
  assert.equal(outputs.pointer, 'LATEST_APPLY_RUN_ID');
  assert.equal(outputs.artifact, 'terraform-state');
  assert.equal(outputs.module_dir, 'infra/github-org');
  await assert.rejects(() => check(trusted, { ...orgEnv, GITHUB_WORKFLOW_REF: env.GITHUB_WORKFLOW_REF }), /trusted main entrypoint/);
  for (const module of ['unknown', '__proto__', 'constructor', '../dotgithub']) await assert.rejects(() => check(trusted, { ...env, APPLY_MODULE: module }), /Unknown Apply module/);
  assert.ok(oidcApply.indexOf('      - name: ' + step) < oidcApply.indexOf('      - name: Mint scoped Variables token'));
});


test('OIDC reruns read the pending marker but cannot mint provider credentials or apply', async () => {
  const workflowText = oidcApply;
  const steps = ['Mint scoped Variables token', 'Guard unresolved apply', 'Refuse Apply rerun after pending check', 'Mint scoped provider token', 'Require a new state artifact', 'Prepare saved Plan', 'Mark apply pending'];
  for (let i = 1; i < steps.length; i++) {
    assert.ok(workflowText.indexOf('      - name: ' + steps[i - 1]) < workflowText.indexOf('      - name: ' + steps[i]), steps[i]);
  }
  assert.match(stepBlock(workflowText, 'Verify current main before minting tokens'), /if: steps\.auth_guard\.outputs\.rerun == 'false'/);
  assert.match(stepBlock(workflowText, 'Refuse Apply rerun after pending check'), /if: steps\.auth_guard\.outputs\.rerun == 'true'[\s\S]*?exit 1/);
  assert.match(stepBlock(workflowText, 'Mint scoped provider token'), /if: steps\.auth_guard\.outputs\.rerun == 'false'/);
  const mint = 'Mint scoped Variables token';
  assert.match(stepBlock(workflowText, mint), /VARIABLES_ACCESS: \$\{\{ steps\.auth_guard\.outputs\.rerun == 'true' && 'read' \|\| 'write' \}\}/);
  for (const access of ['read', 'write']) {
    let actual = null;
    await stepScript(workflowText, mint)({}, {}, {}, { env: { VARIABLES_ACCESS: access } }, () => ({
      mintVariablesToken: async options => { actual = options.access; },
    }));
    assert.equal(actual, access);
  }
  const pending = 'Guard unresolved apply';
  const observed = {};
  const check = actions => stepScript(workflowText, pending)({ rest: { actions } }, context,
    { setOutput: (key, value) => observed[key] = value },
    { env: { STATE_RUN_ID_VARIABLE: 'LATEST_APPLY_RUN_ID_DOTGITHUB' } });
  await check({ getRepoVariable: failApi(404), listRepoVariables: ok });
  assert.equal(observed.pending_run_id, undefined);
  await assert.rejects(() => check({ getRepoVariable: failApi(403) }), /403/);
  await assert.rejects(() => check({ getRepoVariable: failApi(404), listRepoVariables: failApi(503) }), /503/);
  assert.equal(observed.pending_run_id, undefined);
  await assert.rejects(() => check({ getRepoVariable: get('invalid') }), /unresolved apply/);
  assert.equal(observed.pending_run_id, 'unknown');
  await assert.rejects(() => check({ getRepoVariable: get('333') }), /unresolved apply/);
  assert.equal(observed.pending_run_id, '333');
  const notify = stepBlock(workflowText, 'Notify on failure');
  assert.match(notify, /\(\(steps\.auth_guard\.outputs\.rerun == 'true' && steps\.pending_guard\.outcome != 'success'\) \|\|\n\s+\(steps\.auth_guard\.outputs\.rerun == 'false' &&/);
  assert.match(notify, /RERUN_MARKER_UNVERIFIED: \$\{\{ steps\.auth_guard\.outputs\.rerun == 'true' && steps\.pending_guard\.outcome != 'success' && steps\.pending_guard\.outputs\.pending_run_id == '' \}\}/);
  const issues = [];
  await run(workflowText, 'Notify on failure', { WORKING_DIRECTORY: 'infra/dotgithub', PENDING_VARIABLE: 'LATEST_APPLY_RUN_ID_DOTGITHUB', PENDING_RUN_ID: observed.pending_run_id, APPLY_OUTCOME: 'skipped', MARK_PENDING: 'skipped' }, {}, { listForRepo: async () => ({ data: [] }), create: async issue => issues.push(issue) });
  assert.match(issues[0].body, /blocked before mutation by an earlier unresolved apply/);
  assert.match(issues[0].body, /inspect run 333.*LATEST_APPLY_RUN_ID_DOTGITHUB_PENDING_APPLY/);
  await run(workflowText, 'Notify on failure', { WORKING_DIRECTORY: 'infra/dotgithub', PENDING_VARIABLE: 'LATEST_APPLY_RUN_ID_DOTGITHUB', RERUN_MARKER_UNVERIFIED: 'true', APPLY_OUTCOME: 'skipped', MARK_PENDING: 'skipped' }, {}, { listForRepo: async () => ({ data: [] }), create: async issue => issues.push(issue) });
  assert.match(issues[1].body, /rerun could not verify the pending marker/);
  assert.match(issues[1].body, /earlier attempt may have left unresolved state.*verify the state pointer and pending marker/i);
  assert.match(issues[1].body, /Never clear an unverified marker/);
  assert.doesNotMatch(issues[1].body, /blocked before mutation by an earlier unresolved apply/);
  assert.match(stepBlock(workflowText, 'Revoke scoped Variables token'), /if: always\(\) && steps\.oidc\.outputs\.token != ''/);
});

test('OIDC Apply keeps the state writer contract and separate scoped tokens', () => {
  assert.match(oidcApply, /group: \$\{\{ inputs\.module == 'github-org' && 'terraform-state' \|\| 'terraform-state-dotgithub' \}\}\n  cancel-in-progress: false/);
  assert.match(oidcApply, /environment: production/);
  assert.match(oidcApply, /permissions:\n      contents: read\n      actions: write\n      issues: write\n      id-token: write/);
  assert.match(oidcApply, /workflow_call:/);
  assert.doesNotMatch(oidcApply, /\n  (push|workflow_dispatch|pull_request_target):|TF_TOKEN_GITHUB|private-key:/);
  assert.match(oidcApply, /require_no_changes:[\s\S]*?default: true/);
  const order = ['Guard unresolved apply', 'Require a new state artifact', 'Resolve recorded state', 'Download state artifact', 'Require the recorded state', 'Prepare saved Plan', 'Mark apply pending', 'Tofu Apply', 'Require encrypted state before upload', 'Upload state artifact', 'Update latest apply run ID', 'Clear reconciled apply marker', 'Revoke scoped Variables token'];
  for (let i = 1; i < order.length; i++) {
    assert.ok(oidcApply.indexOf('      - name: ' + order[i-1]) < oidcApply.indexOf('      - name: ' + order[i]), order[i]);
  }
  for (const step of ['Guard unresolved apply', 'Require a new state artifact', 'Update latest apply run ID', 'Clear reconciled apply marker', 'Auto-close resolved failure issue']) {
    assert.equal(stepScript(oidcApply, step).toString(), stepScript(apply, step).toString(), step);
  }
  for (const step of ['Guard unresolved apply', 'Resolve recorded state', 'Mark apply pending', 'Update latest apply run ID', 'Clear reconciled apply marker']) {
    assert.match(stepBlock(oidcApply, step), /github-token: \$\{\{ steps\.oidc\.outputs\.token \}\}/);
  }
  for (const step of ['Prepare saved Plan', 'Tofu Apply']) {
    assert.match(stepBlock(oidcApply, step), /GH_TOKEN: \$\{\{ steps\.app\.outputs\.token \|\| steps\.org_app\.outputs\.token \}\}/);
    assert.match(stepBlock(oidcApply, step), /TF_STATE_PASSPHRASE: \$\{\{ secrets\.TF_STATE_PASSPHRASE \}\}/);
  }
  assert.equal((oidcApply.match(/secrets\.TF_STATE_PASSPHRASE/g) || []).length, 2);
  assert.match(stepBlock(oidcApply, 'Upload state artifact'), /name: \$\{\{ steps\.auth_guard\.outputs\.artifact \}\}\n          path: \$\{\{ steps\.auth_guard\.outputs\.module_dir \}\}\/terraform\.tfstate/);
  assert.match(stepBlock(oidcApply, 'Upload state artifact'), /overwrite: false/);
  const orgToken = stepBlock(oidcApply, 'Mint scoped organization provider token');
  assert.match(orgToken, /if: steps\.auth_guard\.outputs\.rerun == 'false' && inputs\.module == 'github-org'/);
  assert.match(orgToken, /repositories: \.github,coi-serviceworker,formicarium,paludarium,vivarium/);
  assert.match(orgToken, /permission-members: write/);
  assert.doesNotMatch(orgToken, /permission-organization-custom-org-roles: write|permission-issues: write|permission-contents: write/);
  const caller = workflow('org-terraform-apply');
  assert.match(caller, /module: github-org\n      require_no_changes: false/);
  assert.doesNotMatch(caller, /TF_TOKEN_GITHUB|private-key:|pull_request_target:/);
  assert.match(stepBlock(oidcApply, 'Revoke scoped Variables token'), /always\(\)/);
});

test('OIDC Apply refuses empty or changed recorded state before mutation', async () => {
  const env = { STATE_RUN_ID_VARIABLE: 'LATEST_APPLY_RUN_ID_DOTGITHUB' };
  await assert.rejects(() => run(oidcApply, 'Resolve recorded state', env, { getRepoVariable: failApi(404), listRepoVariables: ok }), /Refusing to use empty state/);
  await assert.rejects(() => run(oidcApply, 'Resolve recorded state', env, { getRepoVariable: get('222') }), /already recorded/);
  assert.deepEqual(await run(oidcApply, 'Resolve recorded state', env, { getRepoVariable: get('111') }), { run_id: '111' });
  let calls = [];
  const actions = { getRepoVariable: get('112'), createRepoVariable: async v => calls.push(v) };
  await assert.rejects(() => run(oidcApply, 'Mark apply pending', { ...env, SOURCE_RUN_ID: '111' }, actions), /changed since Plan/);
  assert.deepEqual(calls, []);
  actions.getRepoVariable = get('111');
  await run(oidcApply, 'Mark apply pending', { ...env, SOURCE_RUN_ID: '111' }, actions);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'LATEST_APPLY_RUN_ID_DOTGITHUB_PENDING_APPLY');
  assert.equal(calls[0].value, '222');
});

test('OIDC Apply retries token revocation and preserves backup eligibility only after committed state', async () => {
  const step = 'Revoke scoped Variables token';
  assert.match(stepBlock(oidcApply, step), /continue-on-error: \$\{\{ steps\.apply\.outcome == 'success' && steps\.publish_pointer\.outcome == 'success' && steps\.clear_pending\.outcome == 'success' \}\}/);
  let calls = 0;
  const warnings = [];
  const core = { warning: message => warnings.push(message) };
  const env = { VARIABLES_TOKEN: 'synthetic-token' };
  const invoke = fn => stepScript(oidcApply, step)({}, {}, core, { env }, () => ({ revokeVariablesToken: fn }));
  await invoke(async ({ token }) => {
    assert.equal(token, env.VARIABLES_TOKEN);
    if (++calls === 1) throw new Error('synthetic transient');
  });
  assert.equal(calls, 2);
  assert.deepEqual(warnings, []);
  calls = 0;
  await assert.rejects(() => invoke(async () => { calls++; throw new Error('synthetic persistent'); }), /revocation unconfirmed/);
  assert.equal(calls, 3);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /expires automatically/);
});

test('organization scope guard rejects out-of-scope effective variables and old/new grants', () => {
  const script = readFileSync(join(__dirname, '..', '.github', 'scripts', 'opentofu-oidc-apply.sh'), 'utf8');
  const filter = script.match(/jq -e --arg scope "\$expected_scope" '([\s\S]*?)'/)?.[1];
  assert.ok(filter);
  const scope = 'aletheia-works/.github\naletheia-works/vivarium';
  const plan = (repos, resource_changes = []) => ({ variables: { maintainer_repositories: { value: repos } }, resource_changes });
  const grant = (before, after, unknown = false) => ({ type: 'github_team_repository', change: { before, after, after_unknown: { repository: unknown } } });
  const samples = [
    [plan(['.github', 'vivarium'], [grant({ repository: '.github' }, { repository: '.github' })]), true],
    [plan(['.github'], [grant({ repository: 'vivarium' }, null)]), true],
    [plan(['outside']), false],
    [plan(['.github'], [grant({ repository: 'outside' }, null)]), false],
    [plan(['.github'], [grant(null, { repository: 'outside' })]), false],
    [plan(['.github'], [grant(null, {}, true)]), false],
    [plan(['.github'], [grant(null, { repository: '.github' }, true)]), false],
    [plan(null), false],
    [{}, false],
  ];
  for (const [input, expected] of samples) {
    const result = spawnSync('jq', ['-e', '--arg', 'scope', scope, filter], { input: JSON.stringify(input), encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status === 0, expected, JSON.stringify(input));
  }
});


const localPlanContext = {
  repo: { owner: 'aletheia-works', repo: '.github' },
  eventName: 'pull_request_target', ref: 'refs/heads/main',
};
const ownerHead = 'a'.repeat(40);
const ownerEvent = {
  number: 141,
  base: { ref: 'main', repo: { full_name: 'aletheia-works/.github' } },
  head: { sha: ownerHead, repo: { full_name: 'Owner/.github', owner: { login: 'Owner' } } },
};
const ownerMembership = { state: 'active', role: 'admin', user: { login: 'Owner' } };
const ownerPlanEnv = { GITHUB_WORKFLOW_REF: 'aletheia-works/.github/.github/workflows/org-terraform-plan.yml@refs/heads/main' };
function ownerPlanFixture() {
  const pr = { ...structuredClone(ownerEvent), state: 'open', user: { login: 'Owner' } };
  const signed = { headRefOid: ownerHead, headRepository: { nameWithOwner: 'Owner/.github' },
    commits: { nodes: [{ commit: { oid: ownerHead, signature: { isValid: true, state: 'VALID', signer: { login: 'Owner' } } } }] } };
  const member = structuredClone(ownerMembership);
  const outputs = {};
  const calls = [];
  const api = {
    rest: { pulls: { get: async () => { calls.push('pr'); return { data: pr }; } },
      orgs: { getMembershipForUser: async () => { calls.push('membership'); return { data: member }; } } },
    graphql: async (_, args) => {
      assert.deepEqual(args, { owner: 'aletheia-works', repo: '.github', number: 141 });
      calls.push('signature');
      return { repository: { pullRequest: signed } };
    },
  };
  const ctx = { ...localPlanContext, payload: { pull_request: structuredClone(ownerEvent) } };
  const core = { notice() {}, setOutput: (key, value) => { outputs[key] = value; } };
  const authorize = (env = ownerPlanEnv) => stepScript(plan, 'Authorize signed owner head')(api, ctx, core, { env });
  return { pr, signed, member, outputs, calls, api, ctx, authorize };
}

test('local live Plan authorizes only the exact current verified owner-signed head', async () => {
  for (const caller of ['org', 'dotgithub']) {
    const f = ownerPlanFixture();
    await f.authorize({ GITHUB_WORKFLOW_REF: 'aletheia-works/.github/.github/workflows/' + caller + '-terraform-plan.yml@refs/heads/main' });
    assert.deepEqual(f.outputs, { signer: 'Owner', allowed: 'true' });
    assert.deepEqual(f.calls, ['pr', 'signature', 'membership']);
  }
});

for (const [name, mutate] of [
  ['unsigned', f => { f.signed.commits.nodes[0].commit.signature = null; }],
  ['invalid signature', f => { f.signed.commits.nodes[0].commit.signature.isValid = false; }],
  ['unverified state', f => { f.signed.commits.nodes[0].commit.signature.state = 'UNKNOWN_KEY'; }],
  ['different signer', f => { f.signed.commits.nodes[0].commit.signature.signer.login = 'SomeoneElse'; }],
  ['wrong GraphQL commit', f => { f.signed.commits.nodes[0].commit.oid = 'b'.repeat(40); }],
  ['wrong GraphQL head', f => { f.signed.headRefOid = 'b'.repeat(40); }],
  ['wrong GraphQL repository', f => { f.signed.headRepository.nameWithOwner = 'Other/.github'; }],
  ['missing head repository', f => { f.pr.head.repo = null; }],
  ['different current head', f => { f.pr.head.sha = 'b'.repeat(40); }],
  ['different current base', f => { f.pr.base.ref = 'other'; }],
  ['closed PR', f => { f.pr.state = 'closed'; }],
  ['not opened by signer', f => { f.pr.user.login = 'Other'; }],
  ['unrelated fork owner', f => { f.pr.head.repo.owner.login = 'Other'; }],
  ['ordinary member', f => { f.member.role = 'member'; }],
  ['pending membership', f => { f.member.state = 'pending'; }],
  ['mismatched member identity', f => { f.member.user.login = 'Other'; }],
]) {
  test('local live Plan skips ' + name, async () => {
    const f = ownerPlanFixture();
    mutate(f);
    await f.authorize();
    assert.deepEqual(f.outputs, { allowed: 'false' });
  });
}
test('local live Plan refuses an untrusted entrypoint before any authentication query', async () => {
  const f = ownerPlanFixture();
  await assert.rejects(() => f.authorize({ GITHUB_WORKFLOW_REF: 'untrusted' }), /trusted main PR entrypoint/);
  assert.deepEqual(f.calls, []);
  for (const change of [{ eventName: 'pull_request' }, { ref: 'refs/heads/other' }]) {
    const other = ownerPlanFixture();
    Object.assign(other.ctx, change);
    await assert.rejects(() => other.authorize(), /trusted main PR entrypoint/);
  }
});
test('local live Plan skips non-member but fails closed if authorization API is unavailable', async () => {
  const missing = ownerPlanFixture();
  missing.api.rest.orgs.getMembershipForUser = failApi(404);
  await missing.authorize();
  assert.deepEqual(missing.outputs, { allowed: 'false' });
  for (const status of [403, 500]) {
    const f = ownerPlanFixture();
    f.api.rest.orgs.getMembershipForUser = failApi(status);
    await assert.rejects(() => f.authorize(), /HTTP/);
    assert.deepEqual(f.outputs, {});
  }
});
test('local live Plan rechecks the live PR and active owner before checking out exact head', async () => {
  const check = f => stepScript(plan, 'Recheck authorized head before checkout')(f.api, f.ctx, {}, { env: { OWNER_SIGNER: 'Owner' } });
  await check(ownerPlanFixture());
  for (const mutate of [
    f => { f.pr.head.sha = 'b'.repeat(40); },
    f => { f.pr.state = 'closed'; },
    f => { f.member.role = 'member'; },
    f => { f.member.state = 'pending'; },
    f => { f.pr.user.login = 'Other'; },
  ]) {
    const f = ownerPlanFixture();
    mutate(f);
    await assert.rejects(() => check(f), /authorized PR or owner changed/);
  }
  assert.ok(plan.indexOf('      - name: Recheck authorized head before checkout') < plan.indexOf('      - name: Checkout'));
  assert.match(stepBlock(plan, 'Checkout'), /persist-credentials: false/);
  const verify = stepBlock(plan, 'Verify checked-out owner head');
  assert.ok(plan.indexOf('      - name: Checkout') < plan.indexOf('      - name: Verify checked-out owner head'));
  assert.ok(plan.indexOf('      - name: Verify checked-out owner head') < plan.indexOf('      - name: Tofu Init'));
  assert.match(verify, /EXPECTED_HEAD: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  const command = verify.match(/^        run: (.+)$/m)[1];
  const cwd = join(__dirname, '..');
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' });
  assert.equal(head.status, 0);
  for (const [expected, status] of [[head.stdout.trim(), 0], ['0'.repeat(40), 1]]) {
    const result = spawnSync('bash', ['-c', command], { cwd, encoding: 'utf8', env: { ...process.env, EXPECTED_HEAD: expected } });
    assert.equal(result.status, status, result.stderr);
  }
});
test('credential-free validation has no privileged events, state, token or secrets', () => {
  const validate = workflow('opentofu-validate');
  assert.match(validate, /pull_request:/);
  assert.doesNotMatch(validate, /pull_request_target|id-token:|secrets\.|TF_TOKEN_GITHUB|TF_STATE_PASSPHRASE|download-artifact/);
  assert.match(validate, /permissions:\n  contents: read/);
  assert.match(validate, /persist-credentials: false/);
  assert.match(validate, /module: \[github-org, dotgithub\]/);
  assert.match(validate, /tofu fmt -check -recursive/);
  assert.match(validate, /tofu init -backend=false -input=false -lockfile=readonly/);
  assert.match(validate, /id: fmt\n/);
  assert.match(validate, /id: init\n/);
  assert.match(validate, /steps\.fmt\.outcome == 'failure'/);
  assert.match(validate, /steps\.init\.outcome == 'success'/);
  assert.match(validate, /tofu validate -no-color/);
});


test('local live Plan also accepts an owner-signed branch of this repository', async () => {
  const f = ownerPlanFixture();
  f.pr.head.repo = { full_name: 'aletheia-works/.github', owner: { login: 'aletheia-works' } };
  f.ctx.payload.pull_request.head.repo = structuredClone(f.pr.head.repo);
  f.signed.headRepository.nameWithOwner = 'aletheia-works/.github';
  await f.authorize();
  assert.deepEqual(f.outputs, { signer: 'Owner', allowed: 'true' });
});

test('Plan retargeting and bot-authored PRs keep the local authorization boundary', () => {
  for (const name of ['org-terraform-plan', 'dotgithub-terraform-plan']) {
    const caller = workflow(name);
    assert.match(caller, /branches: \[main\]/);
    assert.match(caller, /types: \[opened, synchronize, reopened, edited\]/);
    assert.match(caller, /concurrency:\n  group: (?:org|dotgithub)-local-plan-\$\{\{ github\.event\.pull_request\.number \}\}\n  queue: max\n/);
  }
  assert.match(stepBlock(plan, 'Skip bot-authored local PR'), /github\.repository == 'aletheia-works\/\.github' && github\.event\.pull_request\.user\.type == 'Bot'/);
  assert.match(plan, /timeout-minutes: \$\{\{ github\.repository == 'aletheia-works\/\.github' && 5 \|\| 360 \}\}/);
  assert.match(stepBlock(plan, 'Authorize signed owner head'), /user.type != 'Bot'/);
  assert.match(plan, /group: .*github\.repository == 'aletheia-works\/\.github' && github\.run_id \|\| github\.event\.pull_request\.number \|\| github\.ref/);
  assert.match(plan, /steps\.owner\.outputs\.allowed \|\| steps\.bot\.outputs\.allowed/);
  assert.match(plan, /timeout-minutes: \$\{\{ github\.repository == 'aletheia-works\/\.github' && 15 \|\| 360 \}\}/);
});

test('owner removed between authorization and plan yields a clear failure', async () => {
  const f = ownerPlanFixture();
  f.api.rest.orgs.getMembershipForUser = failApi(404);
  await assert.rejects(() => stepScript(plan, 'Recheck authorized head before checkout')(f.api, f.ctx, {}, { env: { OWNER_SIGNER: 'Owner' } }), /authorized owner changed/);
});

function planStatusFixture() {
  const f = ownerPlanFixture();
  const updates = [];
  const publication = {};
  const comments = [
    { id: 1, user: { login: 'github-actions[bot]' }, body: '## OpenTofu Plan Result (infra/github-org)\nReady to apply\n<!-- tofu-plan:infra/github-org -->' },
    { id: 2, user: { login: 'github-actions[bot]' }, body: '## OpenTofu Plan Result (infra/dotgithub)\nReady to apply\n<!-- tofu-plan:infra/dotgithub -->' },
    { id: 3, user: { login: 'someone' }, body: '## OpenTofu Plan Result (infra/github-org)\nReady to apply\n<!-- tofu-plan:infra/github-org -->' },
    { id: 4, user: { login: 'github-actions[bot]' }, body: '## OpenTofu Plan Result (infra/github-org)\nold duplicate\n<!-- tofu-plan:infra/github-org -->' },
  ];
  f.api.rest.issues = {
    listComments: async () => {},
    updateComment: async update => {
      updates.push(update);
      comments.find(c => c.id === update.comment_id).body = update.body;
    },
    createComment: async comment => {
      comments.push({ id: 5, user: { login: 'github-actions[bot]' }, body: comment.body });
    },
  };
  f.api.paginate = async () => comments;
  f.ctx.runId = 123;
  const report = (env = { WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'false' }) =>
    stepScript(plan, 'Invalidate prior live Plan comment')(f.api, f.ctx, { notice() {} }, { env: { ...ownerPlanEnv, GITHUB_RUN_NUMBER: '10', GITHUB_RUN_ATTEMPT: '1', FAILURE_ATTEMPT: publication.failure_attempt, ...env } });
  return { ...f, updates, comments, publication, report };
}
test('unavailable live Plan replaces only this module’s old bot comments, labels exact head', async () => {
  const f = planStatusFixture();
  await f.report();
  assert.deepEqual(f.updates.map(c => c.comment_id), [1, 4]);
  for (const update of f.updates) {
    assert.match(update.body, /Live Plan unavailable/);
    assert.match(update.body, /skipped by the owner authorization gate/);
    assert.ok(update.body.includes(ownerHead));
    assert.doesNotMatch(update.body, /Ready to apply/);
  }
  const other = planStatusFixture();
  await other.report({ WORKING_DIRECTORY: 'infra/dotgithub', AUTHORIZED: 'true' });
  assert.deepEqual(other.updates.map(c => c.comment_id), [2]);
  assert.match(other.updates[0].body, /did not complete successfully/);
});
test('unavailable live Plan never writes a new comment or overwrites a newer head', async () => {
  const f = planStatusFixture();
  f.pr.head.sha = 'b'.repeat(40);
  await f.report();
  assert.deepEqual(f.updates, []);
  const g = planStatusFixture();
  g.api.paginate = async () => { g.pr.head.sha = 'b'.repeat(40); return g.comments; };
  await g.report();
  assert.deepEqual(g.updates, []);
  const h = planStatusFixture();
  h.comments.length = 0;
  await h.report();
  assert.deepEqual(h.updates, []);
});
test('live Plan success does not publish a stale head after a subsequent push', async () => {
  const f = planStatusFixture();
  f.pr.head.sha = 'b'.repeat(40);
  let read = false;
  await stepScript(plan, 'Post Plan to PR')(f.api, f.ctx, { notice() {} }, { env: {} }, () => { read = true; throw Error('unexpected file access'); });
  assert.equal(read, false);
  assert.deepEqual(f.updates, []);
});


test('current live Plan updates only the matching bot comment with pagination', async () => {
  const f = planStatusFixture();
  f.ctx.issue = { number: ownerEvent.number };
  f.ctx.actor = 'Owner';
  await stepScript(plan, 'Post Plan to PR')(f.api, f.ctx, { notice() {} }, {
    env: { PLAN_OUTPUT_PATH: 'unused', WORKING_DIRECTORY: 'infra/github-org', FMT_STATUS: 'success', VALIDATE_STATUS: 'success', PLAN_STATUS: 'success', ...ownerPlanEnv, GITHUB_RUN_NUMBER: '10', GITHUB_RUN_ATTEMPT: '1' },
  }, () => ({ readFileSync: () => 'No changes.' }));
  assert.deepEqual(f.updates.map(c => c.comment_id), [1, 4]);
  assert.ok(f.updates[0].body.includes('Planned head: ' + ownerHead));
});

test('unavailable reporter runs even if authorization or Plan fails or skips', () => {
  assert.match(plan, /report-unavailable:\n[^]*?needs: \[authorize, plan\]\n    if: >-\n      !cancelled\(\) && github\.repository == 'aletheia-works\/\.github' &&\n      needs\.plan\.result != 'success'\n    runs-on:/);
  assert.match(plan, /outputs:\n      failure_attempt: \$\{\{ steps\.publish\.outputs\.failure_attempt \}\}/);
  assert.match(stepBlock(plan, 'Post Plan to PR'), /id: publish\n/);
  assert.match(stepBlock(plan, 'Invalidate prior live Plan comment'), /FAILURE_ATTEMPT: \$\{\{ needs\.plan\.outputs\.failure_attempt \}\}/);
});

async function publishPlan(f, status = 'failure', attempt = '1', runNumber = '10') {
  f.ctx.issue = { number: ownerEvent.number };
  f.ctx.actor = 'Owner';
  delete f.publication.failure_attempt;
  await stepScript(plan, 'Post Plan to PR')(f.api, f.ctx, { notice() {}, setOutput: (key, value) => { f.publication[key] = value; } }, {
    env: { PLAN_OUTPUT_PATH: 'unused', WORKING_DIRECTORY: 'infra/github-org', FMT_STATUS: 'success', VALIDATE_STATUS: 'success', PLAN_STATUS: status, ...ownerPlanEnv, GITHUB_RUN_NUMBER: runNumber, GITHUB_RUN_ATTEMPT: attempt },
  }, () => ({ readFileSync: () => 'synthetic Plan diagnostics' }));
}

test('failed Plan diagnostics survive the final failure and unavailable reporter', async () => {
  for (const firstPlan of [true, false]) {
    const f = planStatusFixture();
    if (firstPlan) f.comments.length = 0;
    await publishPlan(f);
    const current = f.comments.filter(c => c.user.login === 'github-actions[bot]' && c.body.includes('<!-- tofu-plan:infra/github-org -->'));
    assert.ok(current.length > 0);
    assert.ok(current.every(c => c.body.includes('synthetic Plan diagnostics')));
    if (!firstPlan) {
      // A duplicate from an earlier run must still be invalidated.
      f.comments.push({ id: 6, user: { login: 'github-actions[bot]' }, body: '## OpenTofu Plan Result (infra/github-org)\nold result\n<!-- tofu-plan:infra/github-org -->' });
    }
    f.updates.length = 0;
    await f.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'true' });
    assert.deepEqual(f.updates.map(c => c.comment_id), firstPlan ? [] : [6]);
    assert.ok(current.every(c => c.body.includes('synthetic Plan diagnostics')));
  }
});

test('unavailable reporter invalidates a previous run attempt or a newly unauthorized Plan', async () => {
  for (const env of [{ GITHUB_RUN_ATTEMPT: '2', FAILURE_ATTEMPT: '2', AUTHORIZED: 'true' }, { GITHUB_RUN_ATTEMPT: '2', FAILURE_ATTEMPT: '', AUTHORIZED: 'true' }, { GITHUB_RUN_ATTEMPT: '1', AUTHORIZED: 'false' }]) {
    const f = planStatusFixture();
    await publishPlan(f);
    f.updates.length = 0;
    await f.report({ WORKING_DIRECTORY: 'infra/github-org', ...env });
    assert.deepEqual(f.updates.map(c => c.comment_id), [1, 4]);
    assert.ok(f.updates.every(c => c.body.includes('Live Plan unavailable')));
  }
});

test('Plan publication rechecks head after listing comments and before each write', async () => {
  const f = planStatusFixture();
  f.api.paginate = async () => { f.pr.head.sha = 'b'.repeat(40); return f.comments; };
  await publishPlan(f, 'success');
  assert.deepEqual(f.updates, []);
  const g = planStatusFixture();
  const update = g.api.rest.issues.updateComment;
  g.api.rest.issues.updateComment = async data => {
    await update(data);
    g.pr.head.sha = 'b'.repeat(40);
  };
  await publishPlan(g, 'success');
  assert.deepEqual(g.updates.map(c => c.comment_id), [1]);
});

test('reporter-only rerun preserves the earlier producing Plan attempt', async () => {
  const f = planStatusFixture();
  await publishPlan(f);
  assert.equal(f.publication.failure_attempt, '1');
  f.updates.length = 0;
  await f.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'true', GITHUB_RUN_ATTEMPT: '2' });
  assert.deepEqual(f.updates, []);
  // A genuine rerun that posts a new failed Plan replaces the result.
  await publishPlan(f, 'failure', '3');
  assert.equal(f.publication.failure_attempt, '3');
  f.updates.length = 0;
  await f.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'true', GITHUB_RUN_ATTEMPT: '3' });
  assert.deepEqual(f.updates, []);
});

test('a failure footer from a different workflow run is invalidated', async () => {
  const f = planStatusFixture();
  await publishPlan(f);
  f.ctx.runId = 124;
  f.updates.length = 0;
  await f.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'true' });
  assert.deepEqual(f.updates.map(c => c.comment_id), [1, 4]);
});

test('older Plan runs cannot overwrite a newer result for the same head', async () => {
  for (const newerStatus of ['success', 'failure', 'unavailable']) {
    const f = planStatusFixture();
    await publishPlan(f);
    const oldOutput = f.publication.failure_attempt;
    f.ctx.runId = 124;
    if (newerStatus === 'unavailable') {
      await f.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'false', GITHUB_RUN_NUMBER: '11' });
    } else {
      await publishPlan(f, newerStatus, '1', '11');
    }
    const newerBodies = f.comments.map(c => c.body);
    f.ctx.runId = 123;
    f.updates.length = 0;
    await f.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'true', FAILURE_ATTEMPT: oldOutput, GITHUB_RUN_NUMBER: '10', GITHUB_RUN_ATTEMPT: '2' });
    await assert.rejects(() => publishPlan(f, 'success', '2', '10'), /rerun the newest Plan workflow/);
    assert.deepEqual(f.updates, []);
    assert.deepEqual(f.comments.map(c => c.body), newerBodies);
    // A genuinely newer run can still supersede the previous result.
    f.ctx.runId = 125;
    await publishPlan(f, 'success', '1', '12');
    assert.deepEqual(f.updates.map(c => c.comment_id), [1, 4]);
    assert.ok(f.updates.every(c => c.body.endsWith('<!-- tofu-plan-run:org-terraform-plan.yml:12:1 -->\n')));
  }
});

test('older attempt cannot replace a newer status from the same run', async () => {
  const f = planStatusFixture();
  await publishPlan(f, 'failure', '1');
  await f.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'true', FAILURE_ATTEMPT: '', GITHUB_RUN_ATTEMPT: '2' });
  const bodies = f.comments.map(c => c.body);
  f.updates.length = 0;
  await f.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'true', FAILURE_ATTEMPT: '1', GITHUB_RUN_ATTEMPT: '1' });
  await assert.rejects(() => publishPlan(f, 'success', '1'), /rerun the newest Plan workflow/);
  assert.deepEqual(f.updates, []);
  assert.deepEqual(f.comments.map(c => c.body), bodies);
});

test('module comparison uses the terminal footer rather than marker-like Plan output', async () => {
  const f = planStatusFixture();
  const otherBody = '## OpenTofu Plan Result (infra/dotgithub)\nOutput with marker\n<!-- tofu-plan:infra/github-org -->\nend of output\n<!-- tofu-plan:infra/dotgithub -->\n<!-- tofu-plan-run:dotgithub-terraform-plan.yml:999:1 -->';
  f.comments[1].body = otherBody;
  await publishPlan(f, 'success');
  assert.deepEqual(f.updates.map(c => c.comment_id), [1, 4]);
  f.updates.length = 0;
  await f.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'false', GITHUB_RUN_NUMBER: '11' });
  assert.deepEqual(f.updates.map(c => c.comment_id), [1, 4]);
  assert.equal(f.comments[1].body, otherBody);
});

test('run ordering is numeric, compares attempts only within a run, and is scoped to the caller', async () => {
  const reporter = planStatusFixture();
  await publishPlan(reporter, 'failure', '99', '9');
  reporter.updates.length = 0;
  await reporter.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'false', GITHUB_RUN_NUMBER: '10', GITHUB_RUN_ATTEMPT: '1' });
  assert.deepEqual(reporter.updates.map(c => c.comment_id), [1, 4]);
  reporter.updates.length = 0;
  await reporter.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'false', GITHUB_RUN_NUMBER: '9', GITHUB_RUN_ATTEMPT: '99' });
  assert.deepEqual(reporter.updates, []);
  const f = planStatusFixture();
  await publishPlan(f, 'failure', '99', '9');
  f.updates.length = 0;
  await publishPlan(f, 'success', '1', '10');
  assert.deepEqual(f.updates.map(c => c.comment_id), [1, 4]);
  f.updates.length = 0;
  await f.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'false', GITHUB_RUN_NUMBER: '11', GITHUB_RUN_ATTEMPT: '1' });
  assert.deepEqual(f.updates.map(c => c.comment_id), [1, 4]);
  f.updates.length = 0;
  await publishPlan(f, 'failure', '9', '12');
  await f.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'true', FAILURE_ATTEMPT: '', GITHUB_RUN_NUMBER: '12', GITHUB_RUN_ATTEMPT: '10' });
  f.updates.length = 0;
  await assert.rejects(() => publishPlan(f, 'success', '9', '12'), /rerun the newest Plan workflow/);
  await f.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'false', GITHUB_RUN_NUMBER: '12', GITHUB_RUN_ATTEMPT: '9' });
  assert.deepEqual(f.updates, []);
  // A replacement caller's independent run sequence is not comparable.
  for (const c of [f.comments[0], f.comments[3]]) c.body = c.body.replace('org-terraform-plan.yml:12:10', 'retired-plan.yml:999:99');
  await publishPlan(f, 'success', '1', '1');
  assert.deepEqual(f.updates.map(c => c.comment_id), [1, 4]);
  for (const c of [f.comments[0], f.comments[3]]) c.body = c.body.replace('org-terraform-plan.yml:1:1', 'retired-plan.yml:999:99');
  f.updates.length = 0;
  await f.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'false', GITHUB_RUN_NUMBER: '2' });
  assert.deepEqual(f.updates.map(c => c.comment_id), [1, 4]);
});

test('edited and CRLF Plan comments remain identifiable without trusting output markers', async () => {
  const f = planStatusFixture();
  await publishPlan(f);
  for (const c of [f.comments[0], f.comments[3]]) c.body = (c.body.trimEnd() + '\nOwner note').replace(/\n/g, '\r\n');
  f.updates.length = 0;
  await f.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'true' });
  assert.deepEqual(f.updates, []);
  await f.report({ WORKING_DIRECTORY: 'infra/github-org', AUTHORIZED: 'false', GITHUB_RUN_NUMBER: '11' });
  assert.deepEqual(f.updates.map(c => c.comment_id), [1, 4]);
  f.updates.length = 0;
  await publishPlan(f, 'success', '1', '12');
  assert.deepEqual(f.updates.map(c => c.comment_id), [1, 4]);
});
