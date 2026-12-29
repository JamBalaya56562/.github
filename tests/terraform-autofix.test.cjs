const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');

const yaml = readFileSync(join(__dirname, '..', '.github', 'workflows', 'terraform-autofix.yml'), 'utf8').replace(/\r\n/g, '\n');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function block(name) {
  const start = yaml.indexOf('      - name: ' + name + '\n');
  assert.notEqual(start, -1);
  return yaml.slice(start).split(/\n      - name: /)[0];
}

function script(name) {
  const lines = block(name).split('          script: |\n')[1].split('\n');
  const source = [];
  for (const line of lines) {
    if (line.startsWith('            ')) source.push(line.slice(12));
    else if (line === '') source.push('');
    else break;
  }
  return new AsyncFunction('github', 'context', 'core', source.join('\n'));
}

const event = { number: 118, head: { sha: 'abc', repo: { full_name: 'fork/repo' } } };
const current = { state: 'open', head: event.head };
const closed = { ...current, state: 'closed' };
const newHead = { ...current, head: { ...event.head, sha: 'new' } };
const gone = { ...current, head: { ...event.head, repo: null } };
const renamed = { ...current, head: { ...event.head, repo: { full_name: 'org/renamed' } } };

async function run(name, pr) {
  const outputs = {};
  const notices = [];
  await script(name)(
    { rest: { pulls: { get: async args => {
      assert.deepEqual(args, { owner: 'org', repo: 'repo', pull_number: 118 });
      if (pr instanceof Error) throw pr;
      return { data: pr };
    } } } },
    { repo: { owner: 'org', repo: 'repo' }, payload: { pull_request: event } },
    {
      setOutput: (key, value) => { outputs[key] = value; },
      notice: value => notices.push(value),
      setFailed: value => { throw new Error(value); },
    },
  );
  return { outputs, notices };
}

test('current PR permits autofix', async () => {
  assert.equal((await run('Check PR is still current', current)).outputs.current, 'true');
});
for (const [name, pr] of [['closed', closed], ['updated', newHead], ['deleted fork', gone], ['renamed fork', renamed]]) {
  test(name + ' PR skips checkout', async () => {
    const result = await run('Check PR is still current', pr);
    assert.equal(result.outputs.current, 'false');
    assert.equal(result.notices.length, 1);
  });
  test(name + ' PR makes stale checkout failure harmless', async () => {
    assert.equal((await run('Check checkout failure', pr)).notices.length, 1);
  });
}
test('checkout failure for current PR is a real failure', async () => {
  await assert.rejects(run('Check checkout failure', current), /current open PR/);
});
test('API failures are not hidden', async () => {
  await assert.rejects(run('Check PR is still current', new Error('403')), /403/);
  await assert.rejects(run('Check checkout failure', new Error('403')), /403/);
});
test('checkout and downstream step conditions are wired to the exact event head', () => {
  assert.match(block('Check PR is still current'), /\n        id: current\n/);
  assert.match(block('Checkout exact PR head'), /\n        id: checkout\n/);
  assert.match(block('Checkout exact PR head'), /\n        if: steps\.current\.outputs\.current == 'true'\n/);
  assert.match(block('Checkout exact PR head'), /\n        continue-on-error: true\n/);
  assert.ok(block('Checkout exact PR head').includes('ref: ${{ github.event.pull_request.head.sha }}'));
  assert.ok(block('Checkout exact PR head').includes('repository: ${{ github.event.pull_request.head.repo.full_name }}'));
  assert.match(block('Check checkout failure'), /\n        if: steps\.checkout\.outcome == 'failure'\n/);
  const pushBlock = block('Commit and push fixes');
  for (const [name, value] of Object.entries({
    COMMIT_MESSAGE: 'inputs.commit_message',
    PR_HEAD_REF: 'github.event.pull_request.head.ref',
    PR_HEAD_SHA: 'github.event.pull_request.head.sha',
    PR_HEAD_REPO: 'github.event.pull_request.head.repo.full_name',
    PR_NUMBER: 'github.event.pull_request.number',
    GH_TOKEN: 'github.token',
  })) {
    assert.ok(pushBlock.includes('          ' + name + ': ${{ ' + value + ' }}\n'), name);
  }
  for (const step of ['Setup OpenTofu', 'Tofu Format', 'Commit and push fixes']) {
    assert.match(block(step), /\n        if: steps\.checkout\.outcome == 'success'\n/);
  }
});

const pushScript = block('Commit and push fixes').split('        run: |\n')[1]
  .split('\n').map(line => line.slice(10)).join('\n');

// Run the actual workflow bash body with a simulated GitHub API and git.
// The actual jq expression runs against fixture responses, not a duplicate
// implementation of the decision logic; no network or repository is touched.
const fixture = `
counter=$(mktemp)
trap 'echo "PR API reads: $(cat "$counter")"; rm -f "$counter"' EXIT
echo 0 > "$counter"
added=false
committed=false
ancestor_checked=false
gh() {
  [ "$1" = api ] && [ "$2" = "repos/org/repo/pulls/118" ] && [ "$3" = --jq ] || return 99
  local index status body
  index=$(cat "$counter")
  echo "$((index + 1))" > "$counter"
  read -ra sequence <<< "$GH_SEQUENCE"
  status=\${sequence[$index]:-unexpected}
  case "$status" in
    current) body='{"state":"open","head":{"sha":"abc","repo":{"full_name":"fork/repo"}}}' ;;
    landed) body='{"state":"open","head":{"sha":"fix","repo":{"full_name":"fork/repo"}}}' ;;
    moved) body='{"state":"open","head":{"sha":"new","repo":{"full_name":"fork/repo"}}}' ;;
    closed) body='{"state":"closed","head":{"sha":"abc","repo":{"full_name":"fork/repo"}}}' ;;
    renamed) body='{"state":"open","head":{"sha":"abc","repo":{"full_name":"org/renamed"}}}' ;;
    plain502) echo 'private response fixture: non-JSON gateway'; echo "gh: HTTP 502" >&2; return 1 ;;
    html502) echo 'invalid character < looking for beginning of value: private response fixture' >&2; return 1 ;;
    network) echo 'dial tcp: lookup private network fixture: no such host' >&2; return 1 ;;
    401|403|404|408|429|500|502|503|504) echo "gh: private response fixture (HTTP $status)" >&2; return 1 ;;
    *) echo "Unexpected API request" >&2; return 99 ;;
  esac
  printf '%s\\n' "$body" | "$AUTOFIX_TEST_JQ" -r "$4"
}
sleep() { echo "retry $1" >&2; }
git() {
  case "$1" in
    diff) if [ "$2" = --quiet ]; then return "$DIFF_STATUS"; else return 0; fi ;;
    config) return 0 ;;
    add) [ "$2" = -A ] || return 99; added=true ;;
    commit) [ "$2 $3" = '-m format' ] && [ "$added" = true ] || return 99
      committed=true; echo 'commit called'; return 0 ;;
    rev-parse) if [ "$committed" = true ]; then echo fix; else echo abc; fi ;;
    merge-base) [ "$2 $3 $4" = "--is-ancestor abc HEAD" ] || return 99
      ancestor_checked=true; echo 'ancestry checked' ;;
    push)
      [ "$2 $3 $4" = "--force-with-lease=refs/heads/topic:abc origin HEAD:refs/heads/topic" ] || return 99
      [ "$committed" = true ] && [ "$ancestor_checked" = true ] || return 99
      echo 'push called'
      return "$PUSH_STATUS"
      ;;
    *) return 99 ;;
  esac
}
`;

function push(sequence, { pushStatus = 0, diffStatus = 1 } = {}) {
  const result = spawnSync(process.env.AUTOFIX_TEST_BASH || 'bash', ['-c', fixture + '\n' + pushScript], {
    encoding: 'utf8',
    env: {
      ...process.env,
      AUTOFIX_TEST_JQ: process.env.AUTOFIX_TEST_JQ || 'jq',
      GH_SEQUENCE: sequence,
      DIFF_STATUS: String(diffStatus),
      PUSH_STATUS: String(pushStatus),
      GITHUB_REPOSITORY: 'org/repo',
      PR_HEAD_REPO: 'fork/repo',
      PR_NUMBER: '118',
      PR_HEAD_SHA: 'abc',
      PR_HEAD_REF: 'topic',
      COMMIT_MESSAGE: 'format',
      GH_TOKEN: '',
    },
  });
  assert.ifError(result.error);
  return { status: result.status, output: result.stdout + result.stderr };
}

test('no formatting changes needs no API call or push', () => {
  const result = push('', { diffStatus: 0 });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /No formatting changes/);
  assert.doesNotMatch(result.output, /commit called|push called/);
  assert.match(result.output, /PR API reads: 0/);
});
test('transient API failure retries before push', () => {
  for (const status of ['408', '500', '502', '503', '504', 'plain502', 'html502', 'network']) {
    const result = push(status + ' current');
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /retry 1/);
    assert.match(result.output, /PR API reads: 2/);
    assert.match(result.output, /commit called[\s\S]*ancestry checked[\s\S]*push called/);
    assert.doesNotMatch(result.output, /private (response|network) fixture/);
  }
});
test('persistent or permanent API failure never pushes', () => {
  for (const sequence of ['502 503 502', 'network html502 network', '401', '403', '404', '429']) {
    const result = push(sequence);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /Cannot verify the current PR/);
    assert.doesNotMatch(result.output, /commit called|push called/);
    assert.equal((result.output.match(/retry \d/g) || []).length, sequence.includes(' ') ? 2 : 0);
    assert.match(result.output, new RegExp('PR API reads: ' + (sequence.includes(' ') ? 3 : 1) + '\\b'));
    assert.doesNotMatch(result.output, /private (response|network) fixture/);
    if (sequence === '403') assert.match(result.output, /HTTP 403 \(permission or rate limit\)/);
    if (sequence === '429') assert.match(result.output, /HTTP 429 \(rate limit; retry later\)/);
    if (sequence.startsWith('network')) assert.match(result.output, /transport or response error/);
  }
});
test('closed, moved and renamed PRs skip before any commit', () => {
  for (const status of ['closed', 'moved', 'renamed']) {
    const result = push(status);
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /Skipping autofix/);
    assert.doesNotMatch(result.output, /commit called|push called/);
  }
});
test('successful push needs only the first API read', () => {
  const result = push('current');
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /commit called[\s\S]*ancestry checked[\s\S]*push called/);
  assert.match(result.output, /PR API reads: 1/);
});
test('failed push is verified, including bounded transient retry', () => {
  for (const [status, expected, message] of [
    ['closed', 0, /whether the autofix commit was accepted could not be verified/],
    ['moved', 0, /whether the autofix commit was accepted could not be verified/],
    ['renamed', 0, /whether the autofix commit was accepted could not be verified/],
    ['landed', 0, /commit reached the PR/],
    ['502 landed', 0, /commit reached the PR/],
    ['network landed', 0, /commit reached the PR/],
    ['network html502 network', 1, /result could not be verified/],
    ['current', 1, /push failed for the current open PR/],
    ['403', 1, /result could not be verified/],
  ]) {
    const result = push('current ' + status, { pushStatus: 1 });
    assert.equal(result.status, expected, result.output);
    assert.match(result.output, /commit called[\s\S]*ancestry checked[\s\S]*push called/);
    assert.match(result.output, message);
    assert.doesNotMatch(result.output, /private (response|network) fixture/);
    assert.equal((result.output.match(/push called/g) || []).length, 1);
    assert.match(result.output, new RegExp('PR API reads: ' + (1 + status.split(' ').length) + '\\b'));
  }
});
