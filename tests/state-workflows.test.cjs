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
function stepScript(yaml, name) {
  const start = yaml.indexOf('      - name: ' + name + '\n');
  assert.notEqual(start, -1, name);
  const block = yaml.slice(start).split(/\n      - name: /)[0];
  const marker = '          script: |\n';
  assert.ok(block.includes(marker), name);
  const lines = block.split(marker)[1].split('\n');
  const result = [];
  for (const line of lines) {
    if (line.startsWith('            ')) result.push(line.slice(12));
    else if (line === '') result.push('');
    else break;
  }
  return new AsyncFunction('github', 'context', 'core', 'process', result.join('\n'));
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

async function run(yaml, step, env, actions) {
  const outputs = {};
  await stepScript(yaml, step)(
    { rest: { actions } },
    context,
    { setOutput: (key, value) => { outputs[key] = value; } },
    { env: { ...defaults, ...env } },
  );
  return outputs;
}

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
  await rejectSource({}, { getRepoVariable: get('bad') }, /not a valid run ID/);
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

for (const [name, yaml] of [['seed', seed], ['apply', apply], ['plan', plan], ['backup', backup]]) {
  test(name + ' blocks unresolved applies and does not confuse permission denial with absence', async () => {
    const step = 'Guard unresolved apply';
    const absent = async args => {
      assert.equal(args.name, 'TEST_STATE_PENDING_APPLY');
      throw apiError(404);
    };
    await run(yaml, step, {}, { getRepoVariable: absent, listRepoVariables: ok });
    await assert.rejects(() => run(yaml, step, {}, { getRepoVariable: get('222') }), /unresolved apply/);
    await assert.rejects(() => run(yaml, step, {}, { getRepoVariable: absent, listRepoVariables: failApi(403) }), /403/);
    await assert.rejects(() => run(yaml, step, {}, { getRepoVariable: failApi(500) }), /500/);
  });
}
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
test('workflow ordering and state-publication gates fail closed', () => {
  assert.equal((seed.match(/      expected_recovery_source:/g) || []).length, 2);
  assert.match(seed, /if: steps\.source\.outputs\.download_run_id != ''/);
  assert.match(seed, /run-id: \$\{\{ steps\.source\.outputs\.download_run_id \}\}/);
  assert.ok(apply.indexOf('      - name: Require a new state artifact') < apply.indexOf('      - name: Tofu Apply'));
  assert.match(apply, /run-id: \$\{\{ steps\.source\.outputs\.run_id \}\}/);
  assert.match(apply, /if: always\(\) && steps\.encrypted_state\.outcome == 'success'/);
  assert.match(apply, /if: always\(\) && steps\.upload\.outcome == 'success'/);
  assert.ok(apply.indexOf('      - name: Mark apply pending') < apply.indexOf('      - name: Tofu Apply'));
  assert.match(apply, /if: always\(\) && steps\.publish_pointer\.outcome == 'success'/);
  assert.match(apply, /if: success\(\) && steps\.apply\.outcome == 'success' && steps\.publish_pointer\.outcome == 'success' && steps\.clear_pending\.outcome == 'success'/);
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
