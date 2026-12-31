const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

const yaml = readFileSync(join(__dirname, '..', '.github/workflows/opentofu.yml'), 'utf8').replace(/\r\n/g, '\n');
const block = yaml.split('      - name: Verify scoped OIDC repository variables\n')[1];
assert.ok(block);
const source = block.split('          script: |\n')[1].split('\n').filter(line => line.startsWith('            ')).map(line => line.slice(12)).join('\n');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const probe = new AsyncFunction('core', 'context', 'process', 'fetch', source);
const repo = 'https://api.github.com/repos/aletheia-works/.github/actions/variables';
const name = 'OIDC_STATE_POINTER_PROBE_123_2';
const path = repo + '/' + name;
const oidc = 'fixture-oidc';
const token = 'fixture-token';
const install = 'https://api.github.com/orgs/aletheia-works/installation?client_id=test-client';
const mint = 'https://api.github.com/app/installations/42/access_tokens?client_id=test-client';
const revoke = 'https://api.github.com/installation/token';
const repos = 'https://api.github.com/installation/repositories?per_page=100';

function fixture(overrides = {}) {
  const events = [], masked = [], logs = [];
  let value;
  const fetch = async (url, options) => {
    const method = options.method;
    const body = options.body ? JSON.parse(options.body) : undefined;
    events.push([method, url, body]);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer ' + ([install, mint].includes(url) ? oidc : token));
    const response = (status, data) => ({ status, json: async () => data });
    if (url === install) return response(200, { id: 42, account: { login: 'aletheia-works' } });
    if (url === mint) {
      assert.deepEqual(body, { repositories: ['.github'], permissions: { variables: 'write' } });
      return response(overrides.mintDenied ? 422 : 201, { token, permissions: overrides.permissions ?? { variables: 'write', metadata: 'read' } });
    }
    if (url === repos) return response(200, { total_count: overrides.broadRepo ? 2 : 1, repositories: [{ full_name: 'aletheia-works/.github' }] });
    if (url === repo && method === 'POST') {
      assert.deepEqual(body, { name, value: 'probe-created' });
      if (overrides.collision) return response(422);
      value = body.value;
      return response(201);
    }
    if (url === path && method === 'GET') return response(200, { name, value: overrides.mismatch ? 'wrong' : value });
    if (url === path && method === 'PATCH') {
      assert.deepEqual(body, { name, value: 'probe-updated' });
      value = body.value;
      return response(204);
    }
    if (url === path && method === 'DELETE') return response(overrides.deleteFailure ? 500 : 204);
    if (url === revoke && method === 'DELETE') return response(overrides.revokeFailure ? 500 : 204);
    throw new Error('Unexpected request');
  };
  const core = { getIDToken: async audience => { assert.equal(audience, 'https://github.com/login/oauth'); return oidc; }, setSecret: value => masked.push(value), info: value => logs.push(value) };
  return { events, masked, logs, run: () => probe(core, { runId: 123 }, { env: { CLIENT_ID: 'test-client', GITHUB_RUN_ATTEMPT: '2' } }, fetch) };
}

test('creates, reads, updates, deletes disposable variable and revokes narrowed token', async () => {
  const f = fixture();
  await f.run();
  assert.deepEqual(f.events.map(([method]) => method), ['GET', 'POST', 'GET', 'POST', 'GET', 'PATCH', 'GET', 'DELETE', 'DELETE']);
  assert.deepEqual(f.masked, [oidc, token]);
  assert.ok(f.logs.every(log => !log.includes(oidc) && !log.includes(token)));
  assert.equal(f.events.at(-1)[1], revoke);
});
test('unsupported Variables scope fails without mutation or fallback', async () => {
  const f = fixture({ mintDenied: true });
  await assert.rejects(f.run(), /HTTP 422/);
  assert.equal(f.events.length, 2);
});
for (const [label, overrides] of [['broader permissions', { permissions: { variables: 'write', administration: 'write' } }], ['missing Variables', { permissions: { metadata: 'read' } }], ['broader repository scope', { broadRepo: true }]]) {
  test(label + ' fail closed and revoke', async () => {
    const f = fixture(overrides);
    await assert.rejects(f.run(), /refusing to write/);
    assert.ok(!f.events.some(([, url]) => url.startsWith(repo)));
    assert.equal(f.events.at(-1)[1], revoke);
  });
}
test('collision leaves existing variable untouched', async () => {
  const f = fixture({ collision: true });
  await assert.rejects(f.run(), /HTTP 422/);
  assert.ok(!f.events.some(([method, url]) => method === 'DELETE' && url === path));
  assert.equal(f.events.at(-1)[1], revoke);
});
test('readback mismatch still removes created variable and revokes token', async () => {
  const f = fixture({ mismatch: true });
  await assert.rejects(f.run(), /readback mismatch/);
  assert.equal(f.events.at(-2)[1], path);
  assert.equal(f.events.at(-1)[1], revoke);
});
test('cleanup failure still revokes token and fails workflow', async () => {
  const f = fixture({ deleteFailure: true });
  await assert.rejects(f.run(), /HTTP 500/);
  assert.equal(f.events.at(-1)[1], revoke);
});
test('revocation failure fails workflow', async () => {
  const f = fixture({ revokeFailure: true });
  await assert.rejects(f.run(), /HTTP 500/);
});
