#!/bin/zsh
set -eu
set -o pipefail
unsetopt BG_NICE

repo="${0:A:h:h}"
port="${1:-3100}"
toolkit="${BLOG_DEMO_TOOLKIT:-$HOME/Documents/Codex/2026-11-15/zh-g/work}"
bundled_node="$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node"
node_bin="${BLOG_DEMO_NODE:-$bundled_node}"
mongod="${BLOG_DEMO_MONGOD:-$toolkit/mongodb/bin/mongod}"
opa="${BLOG_DEMO_OPA:-$toolkit/opa/opa}"
[[ -x "$node_bin" ]] || node_bin=$(command -v node || true)
[[ -x "$mongod" ]] || mongod=$(command -v mongod || true)
[[ -x "$opa" ]] || opa=$(command -v opa || true)
export NODE_PATH="$repo/node_modules:$toolkit/runtime-deps/node_modules${NODE_PATH:+:$NODE_PATH}"

for executable in "$node_bin" "$mongod" "$opa"; do
  if [[ ! -x "$executable" ]]; then
    print -u2 "The blog demo requires Node.js 18+, mongod, and OPA v1. See src/app/blog/README.md."
    exit 1
  fi
done
if [[ ! -f "$repo/src/app/blog/blog-app.js" ]]; then
  print -u2 "Blog project directory not found at $repo"
  exit 1
fi

demo_dir=$(mktemp -d "${TMPDIR:-/tmp}/ds593-blog-demo.XXXXXXXX")
mongo_pid=''
blog_pid=''
cleanup() {
  trap - EXIT
  for pid in "$blog_pid" "$mongo_pid"; do
    if [[ -n "$pid" ]]; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  rm -rf -- "$demo_dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$demo_dir/db" "$demo_dir/project"
cp -R "$repo/src" "$demo_dir/project/src"
rk="$repo/rulekeeper/RuleKeeper Middleware"
demo_rk="$demo_dir/project/rulekeeper/RuleKeeper Middleware"
mkdir -p "$demo_rk/pep/policies" "$demo_rk/config" "$demo_rk/utils"
for file in pep/PolicyManager.js pep/DataHelper.js config/version_utils.js config/ConnectionManager.js utils/logger.js; do
  cp "$rk/$file" "$demo_rk/$file"
done
rego="$repo/rulekeeper/RuleKeeper Manager/policies/rego"
for policy in access_control rulekeeper; do
  bundle="$demo_dir/$policy.tar.gz"
  "$opa" build --v0-compatible -t wasm -e rulekeeper/allow -o "$bundle" \
    "$rego/policies/$policy.rego" "$rego/utils" "$rego/rules"
  tar -xOzf "$bundle" /policy.wasm > "$demo_rk/pep/policies/$policy.wasm"
done

mongo_port=$("$node_bin" -e '
const server = require("node:net").createServer();
server.listen(0, "127.0.0.1", () => { console.log(server.address().port); server.close(); });
')
"$mongod" --dbpath "$demo_dir/db" --bind_ip 127.0.0.1 --port "$mongo_port" \
  --replSet blog-demo --logpath "$demo_dir/mongod.log" >/dev/null 2>&1 &
mongo_pid=$!

"$node_bin" - "$demo_dir/project" "$mongo_port" "$port" <<'JS' &
const { randomBytes } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { Mongoose, mongo } = require('mongoose');
const [project, mongoPort, port] = process.argv.slice(2);
const address = `127.0.0.1:${mongoPort}`;
const { createBlogApp } = require(join(project, 'src/app/blog/blog-app'));
const assert = require('node:assert/strict');
const { backfillCommentArticles } = require(join(project, 'src/app/blog/migrate-comments'));
const { loadPolicyManager } = require(join(project, 'src/app/load-policy-manager'));
const operations = require(join(project, 'src/app/blog/operations'));
const mongoose = new Mongoose();

async function initializeReplicaSet() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    let client;
    try {
      client = await mongo.MongoClient.connect(`mongodb://${address}/?directConnection=true`, {
        useUnifiedTopology: true, serverSelectionTimeoutMS: 800
      });
      await client.db('admin').command({
        replSetInitiate: { _id: 'blog-demo', members: [{ _id: 0, host: address }] }
      });
      return;
    } catch (error) {
      if (error.codeName === 'AlreadyInitialized') return;
      if (Date.now() >= deadline) throw error;
    } finally {
      if (client) await client.close();
    }
    await wait(150);
  }
  throw new Error('MongoDB did not start');
}

async function main() {
  const users = ['alice', 'bob'].map(username => ({
    _id: new mongoose.Types.ObjectId(), username, email: `${username}@example.test`
  }));
  const entities = Object.fromEntries(users.map(({ _id }) => [_id, { roles: ['Data Subject'] }]));
  const endpoints = Object.values(operations).flatMap(Object.values).map((endpoint, i) => ({
    endpoint, operation: `blogOperation${i}`
  }));
  const policyData = {
    principals: Object.fromEntries(users.map(({ _id }) => [
      _id, { entity: String(_id), role: 'blog-user' }
    ])),
    entities,
    consents: Object.fromEntries(users.map(({ _id }) => [_id, { purposes: ['blog'] }])),
    operation_endpoints: endpoints,
    operation_purposes: endpoints.map(({ operation }) => ({ operation, purpose: 'blog' })),
    maximum_data: [{ purpose: 'blog', data: ['article-body', 'comment-body'] }],
    data_purposes: ['article-body', 'comment-body'].map(data => ({ data, purposes: ['blog'] })),
    lawfulness_bases: [{ purpose: 'blog', base: 'consent' }],
    role_operations: [{ role: 'blog-user', operations: endpoints.map(({ operation }) => operation) }],
    personal_data_items: ['article-body', 'comment-body'],
    personal_data_tables: [
      { table: 'articles', column: 'author' }, { table: 'comments', column: 'article' }
    ],
    data_location: {
      articles: { body: { data: 'article-body' } },
      comments: { body: { data: 'comment-body' } }
    }
  };
  const password = 'blog-demo-password';
  writeFileSync(join(project, 'rulekeeper/RuleKeeper Middleware/pep/data.json'), JSON.stringify(policyData));

  await initializeReplicaSet();
  const policyManager = await loadPolicyManager(String(users[0]._id));
  mongoose.set('useCreateIndex', true);
  mongoose.set('useFindAndModify', false);
  const { app, models } = createBlogApp({
    mongoose, policyManager, jwtSecret: randomBytes(32).toString('hex')
  });
  await mongoose.connect(`mongodb://${address}/blog_demo?replicaSet=blog-demo`, {
    useNewUrlParser: true, useUnifiedTopology: true, serverSelectionTimeoutMS: 15000
  });
  await Promise.all(Object.values(models).map(model => model.init()));
  for (const values of users) {
    const user = new models.User(values);
    user.setPassword(password);
    await user.save();
  }
  const article = await models.Article.create({
    slug: 'alice-demo', title: 'Alice demo', body: 'Alice owns this article', author: users[0]._id
  });
  await models.Comment.create({ body: 'A demo comment', author: users[0]._id, article: article._id });

  // Use two equivalent fixtures so repeated demonstrations can compare both states.
  async function seedLegacyComment(slug) {
    const legacyArticle = await models.Article.create({
      slug, title: 'Legacy article', author: users[0]._id
    });
    const legacyComment = await models.Comment.create({
      body: 'Legacy comment', author: users[0]._id
    });
    await models.Article.collection.updateOne(
      { _id: legacyArticle._id }, { $push: { comments: legacyComment._id } }
    );
  }
  await seedLegacyComment('migrated-demo');
  const migration = await backfillCommentArticles(mongoose.connection.db);
  assert.deepEqual(migration, { updated: 1, ambiguous: 0 });
  await seedLegacyComment('legacy-demo');

  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(Number(port), '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });
  const api = `http://127.0.0.1:${server.address().port}/api`;
  console.log(`Blog API: ${api}`);
  console.log(`Article: ${api}/articles/alice-demo`);
  console.log(`Legacy article: ${api}/articles/legacy-demo`);
  console.log(`Login: alice@example.test or bob@example.test / ${password}`);
  console.log('Keep this terminal open. Press Ctrl+C to stop the demo.');
}

main().catch(async error => {
  console.error(error.message);
  await mongoose.disconnect();
  process.exitCode = 1;
});
JS
blog_pid=$!
wait "$blog_pid"
