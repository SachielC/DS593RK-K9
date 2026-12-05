# Conduit blog integration

This application adapts the existing Conduit API from `rulekeeper/Use Cases/blog-app` at RuleKeeper revision `a29bc1a`. It retains the original collections, article slugs, account login, profiles, favorites, feed, and nested comment URLs. The integrated application lives in the parent repository at `src/app/blog`.

`User` is the data-subject model. DOG resolves `Article.author → User` and `Comment.article → Article.author → User`. A comment's `author` still identifies the posting user in the API. The article owner is the RuleKeeper data subject for its comments. Article and comment queries run through the DOG read middleware. Writes use the transactional RuleKeeper service. A change to an article's owner requires authorization for both versions of the article and changes who owns its comments.

## Run locally

1. Install the project dependencies with `npm install` from the repository root. Use Node.js 18+ and a MongoDB replica set.
2. Provision `data.json`, `policies/access_control.wasm`, and `policies/rulekeeper.wasm` in `rulekeeper/RuleKeeper Middleware/pep` using the existing RuleKeeper Manager. Register the endpoint strings in [operations.js](operations.js). Mark `articles` and `comments` as personal-data tables and configure the relevant fields, purposes, access roles, and lawful bases.
3. In policy data, use each blog user's MongoDB `_id` string as the principal key. The corresponding entity key is the user's `rulekeeperEntity` when provisioned by an administrator, or the same `_id` string by default. Create the associated entity and consent records in RuleKeeper. A newly registered account can log in immediately and receives access to protected content once its policy principal is provisioned.
4. Set `MONGODB_URI`, `JWT_SECRET` of at least 32 bytes, and `RULEKEEPER_READY_PRINCIPAL` to a provisioned principal key. Run `npm run start:blog`. The default port is 3000. Obtain a token via `POST /api/users/login` and send it as `Authorization: Token <token>` or `Authorization: Bearer <token>`.

For an existing blog database, stop the old application and run `npm run migrate:blog-comments` with the same `MONGODB_URI` before switching traffic. The repeatable migration fills missing `Comment.article` values when exactly one legacy `Article.comments` array points to the comment. It reports ambiguous links for manual resolution and leaves orphaned comments unresolved. Linked comments without a resolvable owner are denied even before migration.

## Protected API behavior

- Article detail, list, feed, tags and favorites apply article read authorization. A list request containing a denied record returns 403, including when the record falls outside the requested page.
- Article and comment create, update and delete evaluate the relevant stored and proposed records. Use `PUT /api/articles/:article` with `{ "article": { "author": "<user ObjectId>" } }` to request a transfer.
- Use `PUT /api/articles/:article/comments/:comment` with `{ "comment": { "body": "updated text" } }` to edit a comment in its article.
- Use `POST /api/articles/batch` with `{ "articles": [{ "title": "First" }, { "title": "Second" }] }` for atomic creates. Each entry defaults to the requesting user as author and may specify an `author` ObjectId. Any denied or invalid entry aborts the entire batch.

## Acceptance tests

Set `OPA_BIN` to OPA v1 and `MONGODB_TEST_URI` and `MONGODB_WRITE_TEST_URI` to a disposable MongoDB replica set, then run `npm test`. The Conduit test compiles the original Rego policies to WASM, logs in through the real API, and checks allowed and denied access, missing ownership, transfer of ownership, and batch rollback.

## Run the interactive demo

From the repository root, start the demo in one terminal:

```sh
/bin/zsh scripts/blog-api-demo.zsh
```

In another terminal, run:

```sh
/bin/zsh scripts/check-blog-api.zsh
```

The checker runs the five blog acceptance scenarios through HTTP:

1. Alice reads her article and its comments and receives HTTP 200 for both.
2. Bob reads the same resources and receives HTTP 403 for both.
3. Alice can read her legacy article, but reading a linked comment without a forward article reference returns HTTP 403. An equivalent fixture repaired using the project's comment migration returns HTTP 200.
4. Alice and Bob each attempt to transfer Alice's article to Bob. Both requests return HTTP 403. A follow-up read confirms Alice remains the owner.
5. Alice submits one article owned by herself followed by one owned by Bob. The batch returns HTTP 403 and a follow-up query confirms that zero articles from the batch persist.

The launcher binds to `127.0.0.1`, creates a disposable MongoDB replica set, compiles the original RuleKeeper policies, and seeds the two demo accounts. The checker can be rerun against the same demo instance. Press Ctrl+C in the launcher terminal to stop the service and remove the temporary database. Pass the same port argument to both scripts if 3100 is occupied.

The scripts can use the local course test tools if present. On another machine, install the root dependencies with `npm install`, and make Node.js 18+, MongoDB `mongod`, and OPA v1 with WASM support available on `PATH`. The launcher also accepts `BLOG_DEMO_NODE`, `BLOG_DEMO_MONGOD`, and `BLOG_DEMO_OPA` as executable paths. The checker accepts `BLOG_DEMO_NODE`.
