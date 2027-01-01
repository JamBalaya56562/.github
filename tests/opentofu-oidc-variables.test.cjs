const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { mint, probe, cleanup, mintVariablesToken, readPlanPointer } = require('../.github/scripts/opentofu-oidc-variables.cjs');

const yaml = readFileSync(join(__dirname, '..', '.github/workflows/opentofu.yml'), 'utf8');
assert.match(yaml, /name: Clean up probe and revoke token\s+if: always\(\) && steps\.variables-token\.outputs\.token != ''/);
const repo = 'https://api.github.com/repos/aletheia-works/.github/actions/variables';
const name = 'OIDC_STATE_POINTER_PROBE_123_2';
const path = repo + '/' + name;
const oidc = 'fixture-oidc';
const token = 'fixture-token';
const install = 'https://api.github.com/orgs/aletheia-works/installation?client_id=test-client';
const issue = 'https://api.github.com/app/installations/42/access_tokens?client_id=test-client';
const revoke = 'https://api.github.com/installation/token';
const repos = 'https://api.github.com/installation/repositories?per_page=100';

function fixture(overrides = {}) {
  const events = [], masked = [], logs = [], outputs = {};
  let value = overrides.collision ? 'unrelated-existing-value' : undefined;
  let readCount = 0;
  const fetch = async (url, options) => {
    const method = options.method;
    const body = options.body ? JSON.parse(options.body) : undefined;
    events.push([method, url, body]);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer ' + ([install, issue].includes(url) ? oidc : token));
    const response = (status, data) => ({ status, json: async () => data });
    if (url === install) return response(200, { id: 42, account: { login: 'aletheia-works' } });
    if (url === issue) {
      assert.deepEqual(body, { repositories: ['.github'], permissions: { actions_variables: overrides.access ?? 'write' } });
      return response(overrides.mintDenied ? 422 : 201, { token, permissions: overrides.permissions ?? { actions_variables: overrides.access ?? 'write', metadata: 'read' } });
    }
    if (url === repos) return response(200, { total_count: overrides.broadRepo ? 2 : 1, repositories: [{ full_name: 'aletheia-works/.github' }] });
    if (url === repo && method === 'POST') {
      assert.deepEqual(body, { name, value: 'probe-created:' + outputs.marker });
      if (overrides.collision) return response(422);
      value = body.value;
      if (overrides.lostCreate) throw new Error('private fixture transport');
      return response(201);
    }
    if (url === path && method === 'GET') {
      readCount++;
      return value === undefined ? response(404) : response(200, { name, value: overrides.mismatch && readCount === 1 ? 'wrong' : value });
    }
    if (url === path && method === 'PATCH') {
      assert.deepEqual(body, { name, value: 'probe-updated:' + outputs.marker });
      value = body.value;
      return response(204);
    }
    if (url === path && method === 'DELETE') {
      if (overrides.deleteFailure) return response(500);
      value = undefined;
      return response(204);
    }
    if (url === revoke && method === 'DELETE') return response(overrides.revokeFailure ? 500 : 204);
    throw new Error('Unexpected request');
  };
  const core = {
    getIDToken: async aud => { assert.equal(aud, 'https://github.com/login/oauth'); return oidc; },
    setSecret: v => masked.push(v),
    setOutput: (k, v) => { outputs[k] = v; },
    info: v => logs.push(v),
  };
  const args = () => ({ core, context: { runId: 123 }, env: { CLIENT_ID: 'test-client', GITHUB_RUN_ATTEMPT: '2', PROBE_TOKEN: outputs.token, PROBE_NAME: outputs.name, PROBE_MARKER: outputs.marker, PROBE_SCOPED: outputs.scoped }, fetch });
  return { events, masked, logs, outputs, value: () => value, mint: () => mint(args()), mintRead: () => mintVariablesToken({ ...args(), access: "read" }), probe: () => probe(args()), cleanup: () => cleanup(args()) };
}
const deleted = f => f.events.some(([method, url]) => method === 'DELETE' && url === path);
const revoked = f => f.events.some(([method, url]) => method === 'DELETE' && url === revoke);

test('creates, reads, updates, verifies ownership, deletes and revokes narrowed token', async () => {
  const f = fixture();
  await f.mint(); await f.probe(); await f.cleanup();
  assert.deepEqual(f.events.map(([method]) => method), ['GET', 'POST', 'GET', 'POST', 'GET', 'PATCH', 'GET', 'GET', 'DELETE', 'DELETE']);
  assert.ok(deleted(f) && revoked(f));
  assert.equal(f.value(), undefined);
  assert.ok(f.masked.includes(oidc) && f.masked.includes(token));
  assert.ok(f.logs.every(log => !log.includes(oidc) && !log.includes(token)));
  assert.ok(f.logs.some(log => log.includes(f.outputs.marker)));
});
test('unsupported Variables scope fails without mutation or fallback', async () => {
  const f = fixture({ mintDenied: true });
  await assert.rejects(f.mint(), /HTTP 422/);
  await f.cleanup();
  assert.equal(f.events.length, 2);
});
for (const [label, overrides] of [['broader permissions', { permissions: { actions_variables: 'write', administration: 'write' } }], ['missing Variables', { permissions: { metadata: 'read' } }], ['broader repository scope', { broadRepo: true }]]) {
  test(label + ' fail closed and revoke', async () => {
    const f = fixture(overrides);
    await assert.rejects(f.mint(), /refusing to write/);
    await f.cleanup();
    assert.ok(!f.events.some(([, url]) => url.startsWith(repo)));
    assert.ok(revoked(f));
  });
}
test('collision leaves existing variable untouched and revokes token', async () => {
  const f = fixture({ collision: true });
  await f.mint();
  await assert.rejects(f.probe(), /HTTP 422/);
  await assert.rejects(f.cleanup(), /refusing deletion/);
  assert.ok(!deleted(f) && revoked(f));
});
test('lost create response is reconciled by marker and removes only owned variable', async () => {
  const f = fixture({ lostCreate: true });
  await f.mint();
  await assert.rejects(f.probe(), /transport/);
  await f.cleanup();
  assert.ok(deleted(f) && revoked(f));
  assert.equal(f.value(), undefined);
});
test('readback mismatch still removes owned variable and revokes token', async () => {
  const f = fixture({ mismatch: true });
  await f.mint();
  await assert.rejects(f.probe(), /readback mismatch/);
  await f.cleanup();
  assert.deepEqual(f.events.at(-2).slice(0, 2), ['DELETE', path]);
  assert.deepEqual(f.events.at(-1).slice(0, 2), ['DELETE', revoke]);
});
test('cancellation before probe still revokes token without deleting anything', async () => {
  const f = fixture();
  await f.mint(); await f.cleanup();
  assert.ok(!deleted(f) && revoked(f));
});
test('cleanup failure still revokes token and fails workflow', async () => {
  const f = fixture({ deleteFailure: true });
  await f.mint(); await f.probe();
  await assert.rejects(f.cleanup(), /HTTP 500/);
  assert.ok(deleted(f) && revoked(f));
});
test('revocation failure fails workflow', async () => {
  const f = fixture({ revokeFailure: true });
  await f.mint(); await f.probe();
  await assert.rejects(f.cleanup(), /HTTP 500/);
});

test('Plan Variables token is read-only and refuses a broader grant', async () => {
  const good = fixture({ access: 'read' });
  await good.mintRead();
  await good.cleanup();
  assert.ok(good.logs.some(log => log.includes('Variables read')));
  assert.ok(revoked(good));
  const broad = fixture({ access: 'read', permissions: { actions_variables: 'write' } });
  await assert.rejects(broad.mintRead(), /Unexpected installation token permissions/);
  await broad.cleanup();
  assert.ok(revoked(broad));
});

test('Plan pointer is read-only, checks pending marker, and rejects stale or invalid state', async () => {
  for (const [operation, variable, artifact, directory] of [
    ['plan-github-org', 'LATEST_APPLY_RUN_ID', 'terraform-state', 'infra/github-org'],
    ['plan-dotgithub', 'LATEST_APPLY_RUN_ID_DOTGITHUB', 'terraform-state-dotgithub', 'infra/dotgithub'],
  ]) {
    const calls = [], outputs = {};
    const core = { setOutput: (k, v) => { outputs[k] = v; }, info() {} };
    const check = (overrides = {}) => readPlanPointer({
      core,
      requireExpected: overrides.requireExpected ?? false,
      env: { PLAN_OPERATION: operation, VARIABLES_TOKEN: token, EXPECTED_RUN_ID: overrides.expected ?? '' },
      fetch: async (url, options) => {
        assert.equal(options.method, 'GET');
        calls.push(url);
        if (url.endsWith('_PENDING_APPLY')) return { status: overrides.marker ?? 404, json: async () => ({ name: variable + '_PENDING_APPLY' }) };
        if (url.endsWith('?per_page=1')) return { status: overrides.list ?? 200, json: async () => ({}) };
        assert.equal(url, repo + '/' + variable);
        return { status: overrides.status ?? 200, json: async () => ({ name: variable, value: overrides.value ?? '123' }) };
      },
    });
    await check();
    assert.deepEqual(outputs, { run_id: '123', artifact, directory });
    await check({ expected: '123', requireExpected: true });
    await assert.rejects(check({ requireExpected: true }), /Missing expected Plan state pointer/);
    await assert.rejects(check({ marker: 200 }), /Unresolved apply/);
    await assert.rejects(check({ list: 403 }), /HTTP 403/);
    await assert.rejects(check({ status: 404 }), /HTTP 404/);
    await assert.rejects(check({ value: 'not-a-run' }), /invalid recorded state/);
    await assert.rejects(check({ expected: '999' }), /changed during plan/);
  }
  await assert.rejects(readPlanPointer({ core: {}, env: { PLAN_OPERATION: '__proto__', VARIABLES_TOKEN: token }, fetch: async () => { throw new Error('Unexpected request'); } }), /Unexpected Plan target/);
});

test('queued local Plan ignores old vars context and rejects state changes or a concurrent Apply', async () => {
  const outputs = {};
  let markerReads = 0, run = '456', raced = false;
  const core = { setOutput(k,v) { outputs[k]=v; }, info() {} };
  const read = (expected='', requireExpected=false) => readPlanPointer({
    core, requireExpected,
    env: { PLAN_OPERATION: 'plan-github-org', VARIABLES_TOKEN: token, EXPECTED_RUN_ID: expected, LATEST_APPLY_RUN_ID: '123' },
    fetch: async (url, options) => {
      assert.equal(options.method, 'GET');
      if (url.endsWith('_PENDING_APPLY')) {
        markerReads++;
        return { status: raced && markerReads % 2 === 0 ? 200 : 404, json: async () => ({}) };
      }
      if (url.endsWith('?per_page=1')) return { status: 200, json: async () => ({}) };
      return { status: 200, json: async () => ({ name: 'LATEST_APPLY_RUN_ID', value: run }) };
    },
  });
  await read();
  assert.equal(outputs.run_id, '456');
  await read('456', true);
  run = '789';
  await assert.rejects(read('456', true), /changed during plan/);
  markerReads=0;
  raced=true;
  await assert.rejects(read(), /Unresolved apply/);
});
