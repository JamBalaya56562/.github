const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

const workflow = name => readFileSync(join(__dirname, '..', '.github', 'workflows', name + '.yml'), 'utf8').replace(/\r\n/g, '\n');
const token = 'TF_TOKEN_GITHUB';
const passphrase = 'TF_STATE_PASSPHRASE';
const contracts = { plan: [token, passphrase], apply: [token, passphrase], autofix: [token] };

// Strip YAML comments, not the text of a literal/folded block. Expressions
// embedded in a run/script block are interpolated even in shell comments.
function uncomment(yaml) {
  let scalarIndent = -1;
  return yaml.split('\n').map(line => {
    if (!line.trim()) return '';
    const indent = line.length - line.trimStart().length;
    if (scalarIndent >= 0 && indent > scalarIndent) return line;
    scalarIndent = -1;
    let quote = '';
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (quote === '"') {
        if (char === '\\') i++;
        else if (char === '"') quote = '';
      } else if (quote === "'") {
        if (char === "'" && line[i + 1] === "'") i++;
        else if (char === "'") quote = '';
      } else if (char === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
        line = line.slice(0, i);
        break;
      } else if (char === '"' || char === "'") {
        quote = char;
      }
    }
    line = line.trimEnd();
    if (/:\s*[|>][-+1-9]*$/.test(line)) scalarIndent = indent;
    return line;
  }).join('\n');
}

// These fixtures deliberately require a block map for secrets. Do not
// silently skip unfamiliar YAML spellings: fail and update the test if the
// supported contract syntax changes. actionlint separately checks the YAML.
function secretBlock(yaml) {
  const lines = uncomment(yaml).split('\n');
  const indexes = lines.flatMap((line, i) => /^    secrets\s*:/.test(line) ? [i] : []);
  assert.equal(indexes.length, 1, 'expected exactly one secrets map');
  assert.equal(lines[indexes[0]], '    secrets:', 'expected a block secrets map, not inheritance or flow syntax');
  const block = [];
  for (const line of lines.slice(indexes[0] + 1)) {
    if (!line.trim()) continue;
    if (!line.startsWith('      ')) break;
    block.push(line);
  }
  assert.ok(block.length, 'empty secrets map');
  return block;
}

function declaredSecrets(yaml, required = false) {
  const definitions = new Map();
  let name;
  for (const line of secretBlock(yaml)) {
    const declaration = line.match(/^      (\w+):$/);
    if (declaration) {
      name = declaration[1];
      assert.ok(!definitions.has(name), 'duplicate secret: ' + name);
      definitions.set(name, new Map());
      continue;
    }
    const field = line.match(/^        (description|required):\s+(.+)$/);
    assert.ok(name && field, 'unrecognised secret declaration: ' + line);
    const fields = definitions.get(name);
    assert.ok(!fields.has(field[1]), 'duplicate field: ' + field[1]);
    fields.set(field[1], field[2]);
  }
  for (const [secret, fields] of definitions) {
    assert.equal(fields.get('required'), String(required),
      secret + ' has an unexpected required flag');
    if (!required) assert.ok(fields.get('description'), 'missing secret description: ' + secret);
  }
  return [...definitions.keys()].sort();
}

function usedSecrets(yaml) {
  const names = new Set();
  for (const [, expression] of uncomment(yaml).matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
    const remaining = expression.replace(/\bsecrets\.(\w+)\b|\bsecrets\[\s*['"](\w+)['"]\s*\]/g,
      (_, dot, bracket) => { names.add(dot || bracket); return ''; });
    assert.doesNotMatch(remaining, /\bsecrets\b/, 'unrecognised or dynamic secret expression');
  }
  names.delete('GITHUB_TOKEN');
  return [...names].sort();
}

function mappedSecrets(yaml) {
  const names = new Set();
  for (const line of secretBlock(yaml)) {
    const mapping = line.match(/^      (\w+):\s*\$\{\{\s*secrets\.(\w+)\s*\}\}$/);
    assert.ok(mapping, 'unrecognised secret mapping: ' + line);
    const [, name, value] = mapping;
    assert.equal(name, value, 'secret must map to the same name');
    assert.ok(!names.has(name), 'duplicate secret mapping: ' + name);
    names.add(name);
  }
  return [...names].sort();
}

for (const [kind, contract] of Object.entries(contracts)) {
  test(kind + ' declares exactly its referenced caller secrets', () => {
    const yaml = workflow('terraform-' + kind);
    assert.deepEqual(declaredSecrets(yaml), [...contract].sort());
    assert.deepEqual(usedSecrets(yaml), [...contract].sort());
  });
  for (const module of ['dotgithub', 'org']) {
    if (kind === 'apply' || kind === 'plan') continue;
    test(module + ' ' + kind + ' passes precisely the declared names', () => {
      const caller = workflow(module + '-terraform-' + kind);
      assert.ok(caller.includes('uses: ./.github/workflows/terraform-' + kind + '.yml'));
      assert.deepEqual(mappedSecrets(caller), [...contract].sort());
      assert.deepEqual(usedSecrets(caller), [...contract].sort());
    });
  }
}

test('local OIDC Plan uses only the state passphrase', () => {
  assert.deepEqual(usedSecrets(workflow('opentofu-plan')), [passphrase]);
});

for (const module of ['dotgithub', 'org']) {
  test(module + ' OIDC Apply declares, uses and maps only the state passphrase', () => {
    const reusable = workflow('terraform-apply-oidc');
    const caller = workflow(module + '-terraform-apply');
    assert.match(caller, /uses: \.\/\.github\/workflows\/terraform-apply-oidc\.yml/);
    assert.deepEqual(declaredSecrets(reusable, true), [passphrase]);
    assert.deepEqual(usedSecrets(reusable), [passphrase]);
    assert.deepEqual(mappedSecrets(caller), [passphrase]);
    assert.deepEqual(usedSecrets(caller), [passphrase]);
    assert.match(reusable, /^    environment: production$/m);
    assert.throws(() => declaredSecrets(reusable.replace('required: true', 'required: false'), true), /required flag/);
    const extra = caller.replace('    secrets:', '    secrets:\n      TF_TOKEN_GITHUB: ${{ secrets.TF_TOKEN_GITHUB }}');
    assert.notDeepEqual(mappedSecrets(extra), [passphrase]);
  });
}

test('only real secret use counts, not the caller example or inline YAML comments', () => {
  const yaml = workflow('terraform-apply').replace(
    /^          TF_STATE_PASSPHRASE: \$\{\{ secrets\.TF_STATE_PASSPHRASE \}\}$/m, '          TF_STATE_PASSPHRASE: ""');
  assert.deepEqual(usedSecrets(yaml), [token]);
  assert.deepEqual(usedSecrets('# ${{ secrets.EXTRA }}\nenv:\n  TOKEN: ${{ secrets.TF_TOKEN_GITHUB }} # ${{ secrets.EXTRA }}'), [token]);
  assert.deepEqual(usedSecrets('run: |\n  # ${{ secrets.EXTRA }}'), ['EXTRA']);
});

test('secret names with digits or lowercase and compact mappings cannot hide', () => {
  const caller = workflow('org-terraform-autofix');
  const reusable = workflow('terraform-autofix');
  for (const extra of ['TF_TOKEN_GITHUB2', 'tf_extra']) {
    const declaration = '    secrets:\n      ' + extra + ':\n        description: "Extra"\n        required: false';
    assert.ok(declaredSecrets(reusable.replace('    secrets:', declaration)).includes(extra));
    const mapping = '    secrets:\n      ' + extra + ': ${{secrets.' + extra + '}} # extra';
    assert.ok(mappedSecrets(caller.replace('    secrets:', mapping)).includes(extra));
    assert.deepEqual(usedSecrets('env:\n  EXTRA: ${{ secrets.' + extra + ' }}'), [extra]);
  }
});

test('unrecognised and duplicate declarations/mappings fail closed', () => {
  const reusable = workflow('terraform-autofix');
  const caller = workflow('org-terraform-autofix');
  assert.throws(() => declaredSecrets(reusable.replace('    secrets:', '    secrets:\n      EXTRA: { required: false }')), /unrecognised/);
  assert.throws(() => mappedSecrets(caller.replace('    secrets:', '    secrets:\n      EXTRA: invalid')), /unrecognised/);
  assert.throws(() => mappedSecrets(caller.replace('    secrets:', '    secrets: inherit')), /block secrets map/);
  assert.throws(() => mappedSecrets(caller.replace('    secrets:', '    secrets:\n      TF_TOKEN_GITHUB: ${{ secrets.TF_TOKEN_GITHUB }}')), /duplicate/);
  assert.throws(() => usedSecrets("env:\n  TOKEN: ${{ secrets[inputs.secret_name] }}"), /dynamic/);
});

test('apply retains a job environment and the production default', () => {
  const yaml = workflow('terraform-apply');
  assert.match(yaml, /^      environment:\n(?:^        .+\n)*^        default: production$/m);
  assert.match(yaml, /^    environment: \$\{\{ inputs\.environment \}\}$/m);
});
