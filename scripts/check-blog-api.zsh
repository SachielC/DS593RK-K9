#!/bin/zsh
set -eu

bundled_node="$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node"
node_bin="${BLOG_DEMO_NODE:-$bundled_node}"
[[ -x "$node_bin" ]] || node_bin=$(command -v node || true)
if [[ ! -x "$node_bin" ]]; then
  print -u2 "Could not find the Node executable at $node_bin"
  exit 1
fi

"$node_bin" - "http://127.0.0.1:${1:-3100}/api" <<'JS'
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const api = process.argv[2];
const articlePath = '/articles/alice-demo';
const legacyPath = '/articles/legacy-demo';

async function request({ method = 'GET', endpoint, user, token, body, expected }) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${api}${endpoint}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000)
  });
  const text = await response.text();
  const label = `${user}  ${method} ${endpoint}`;
  assert.equal(response.status, expected, `${label} returned HTTP ${response.status}. Expected HTTP ${expected}.`);
  if (token) console.log(`  ${label}  →  HTTP ${response.status}`);
  return response.ok && text ? JSON.parse(text) : null;
}

async function login(user) {
  const result = await request({
    method: 'POST', endpoint: '/users/login', user, expected: 200,
    body: { user: { email: `${user}@example.test`, password: 'blog-demo-password' } }
  });
  return result.user.token;
}

async function check() {
  const alice = { user: 'Alice', token: await login('alice') };
  const bob = { user: 'Bob', token: await login('bob') };
  // The login response includes the account ID as a claim in the issued token.
  const { id: bobId } = JSON.parse(Buffer.from(bob.token.split('.')[1], 'base64url').toString('utf8'));

  console.log('1. Authorized access');
  await request({ ...alice, endpoint: articlePath, expected: 200 });
  const comments = await request({ ...alice, endpoint: `${articlePath}/comments`, expected: 200 });
  assert.ok(comments.comments.length > 0, 'Expected to read at least one demo comment with a resolved owner.');

  console.log('2. Unauthorized access');
  await request({ ...bob, endpoint: articlePath, expected: 403 });
  await request({ ...bob, endpoint: `${articlePath}/comments`, expected: 403 });

  console.log('3. Missing ownership reference');
  await request({ ...alice, endpoint: legacyPath, expected: 200 });
  await request({ ...alice, endpoint: `${legacyPath}/comments`, expected: 403 });
  const migrated = await request({ ...alice, endpoint: '/articles/migrated-demo/comments', expected: 200 });
  assert.equal(migrated.comments.length, 1, 'Expected one readable comment after migration.');
  console.log('  The comment with the restored ownership reference is readable.');

  console.log('4. Authorization before and after an ownership change');
  const transfer = { method: 'PUT', endpoint: articlePath, body: { article: { author: bobId } }, expected: 403 };
  await request({ ...alice, ...transfer });
  console.log('  Alice is authorized for the current ownership state only.');
  await request({ ...bob, ...transfer });
  console.log('  Bob is authorized for the proposed ownership state only.');
  const current = await request({ ...alice, endpoint: articlePath, expected: 200 });
  assert.equal(current.article.author.username, 'alice');
  console.log('  Confirmed that Alice is still the owner.');

  console.log('5. Rollback of an unauthorized batch write');
  const tag = `demo-batch-${randomUUID()}`;
  await request({
    ...alice, method: 'POST', endpoint: '/articles/batch', expected: 403,
    body: { articles: [
      { title: 'Authorized batch entry', tagList: [tag] },
      { title: 'Unauthorized batch entry', author: bobId, tagList: [tag] }
    ] }
  });
  const batchMatches = await request({ ...alice, endpoint: `/articles?tag=${tag}`, expected: 200 });
  assert.equal(batchMatches.articlesCount, 0, 'Expected zero articles to persist from the rejected batch.');
  console.log('  Articles persisted from this batch: 0');

  console.log('Passed all 5 blog integration scenarios.');
}

check().catch(error => {
  if (error.cause?.code === 'ECONNREFUSED') {
    console.error(`Could not connect to ${api}. Keep the blog API running in its terminal.`);
  } else {
    console.error(`Check failed: ${error.message}`);
  }
  process.exitCode = 1;
});
JS
