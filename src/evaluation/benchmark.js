'use strict';

/**
 * benchmark.js
 * Comprehensive latency, throughput, scaling, and developer-effort benchmark
 * comparing:
 *   1. Baseline MERN (Express + JWT + unguarded store)
 *   2. Manual RuleKeeper (1-hop personal_data_tables + NodeCache + Rego policy)
 *   3. DOG + RuleKeeper (DOGBuilder + OwnerResolver + RuleKeeperRecordPolicy)
 *   4. K9db Facsimile (Native sharded-by-owner + O(1) incremental index)
 *   5. K9db Facsimile + RuleKeeper Policy (K9db shard ownership + Rego consent/minimization)
 *
 * Run with: node src/evaluation/benchmark.js
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { AsyncLocalStorage } = require('node:async_hooks');
const express = require('express');
const jwt = require('jsonwebtoken');
const { Mongoose } = require('mongoose');

const { annotateOwnership, OwnershipType, OnDeleteBehavior } = require('../dog/SchemaAnnotation');
const { DOGBuilder } = require('../dog/DOGBuilder');
const { inferOwners, buildOwnershipMap } = require('../dog/OwnershipInference');
const { PolicyTranslator } = require('../dog/PolicyTranslator');
const { descriptorsFromLocalDOG } = require('../resolver/adapters/LocalDOGAdapter');
const { resolveOwners } = require('../resolver/OwnerResolver');
const { createRecordPolicy } = require('../integration/RuleKeeperRecordPolicy');

const {
  AsyncDocumentStore,
  buildEvaluationDOG,
  createEvaluationPolicyData,
  createConfiguredPolicyManager,
  seedEvaluationStore
} = require('./fixtures');
const { LocalPolicyManager } = require('./policy-engine');
const { createManualRuleKeeperMiddleware, collectFlatKeys } = require('./manual-baseline');
const { K9dbFacsimile } = require('./k9db-facsimile');
const { measureDeveloperEffort } = require('./developer-effort');

// ---------------------------------------------------------------------------
// Statistics helpers
// ---------------------------------------------------------------------------

function computeStats(samplesNs, totalWallNs = null) {
  const sorted = [...samplesNs].sort((a, b) => a - b);
  const n = sorted.length;
  const toMs = ns => ns / 1e6;
  const sum = sorted.reduce((a, b) => a + b, 0);
  const percentile = p => {
    if (n === 0) return 0;
    const idx = Math.min(n - 1, Math.floor(p * (n - 1)));
    return toMs(sorted[idx]);
  };
  const meanMs = n === 0 ? 0 : toMs(sum / n);
  const meanUs = n === 0 ? 0 : (sum / n) / 1000;
  const wallSec = totalWallNs ? totalWallNs / 1e9 : (sum / 1e9);
  const throughputRps = wallSec > 0 ? n / wallSec : 0;

  return {
    count: n,
    minMs: round3(n ? toMs(sorted[0]) : 0),
    meanMs: round3(meanMs),
    meanUs: round3(meanUs),
    p50Ms: round3(percentile(0.5)),
    p95Ms: round3(percentile(0.95)),
    p99Ms: round3(percentile(0.99)),
    maxMs: round3(n ? toMs(sorted[n - 1]) : 0),
    throughputRps: Math.round(throughputRps)
  };
}

function round3(x) {
  return Math.round(x * 1000) / 1000;
}

async function benchAsync(fn, { warmup = 25, iterations = 200, concurrency = 1 } = {}) {
  for (let i = 0; i < warmup; i++) await fn(i);

  const samplesNs = [];
  const wallStart = process.hrtime.bigint();
  if (concurrency <= 1) {
    for (let i = 0; i < iterations; i++) {
      const t0 = process.hrtime.bigint();
      await fn(i);
      samplesNs.push(Number(process.hrtime.bigint() - t0));
    }
  } else {
    let nextIdx = 0;
    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= iterations) break;
        const t0 = process.hrtime.bigint();
        await fn(idx);
        samplesNs.push(Number(process.hrtime.bigint() - t0));
      }
    });
    await Promise.all(workers);
  }
  const wallNs = Number(process.hrtime.bigint() - wallStart);
  return computeStats(samplesNs, wallNs);
}

function benchSync(fn, { warmup = 20, iterations = 150 } = {}) {
  for (let i = 0; i < warmup; i++) fn(i);
  const samplesNs = [];
  const wallStart = process.hrtime.bigint();
  for (let i = 0; i < iterations; i++) {
    const t0 = process.hrtime.bigint();
    fn(i);
    samplesNs.push(Number(process.hrtime.bigint() - t0));
  }
  const wallNs = Number(process.hrtime.bigint() - wallStart);
  return computeStats(samplesNs, wallNs);
}

// ---------------------------------------------------------------------------
// 1. Offline DOG Build, Inference & Policy Translation Latency
// ---------------------------------------------------------------------------

function buildSyntheticChainMongoose(depth) {
  const mongoose = new Mongoose();
  const { Schema } = mongoose;
  const { ObjectId } = Schema.Types;
  mongoose.model('Node0', new Schema({ name: String }));
  for (let i = 1; i <= depth; i++) {
    mongoose.model(`Node${i}`, new Schema({
      parent: annotateOwnership(
        { type: ObjectId, ref: `Node${i - 1}` },
        { type: OwnershipType.OWNED_BY, dataSubject: `Node${i - 1}` }
      )
    }));
  }
  return mongoose;
}

function buildSyntheticDagMongoose(numCollections) {
  const mongoose = new Mongoose();
  const { Schema } = mongoose;
  const { ObjectId } = Schema.Types;
  mongoose.model('User', new Schema({ name: String }));
  for (let i = 1; i < numCollections; i++) {
    const parent1 = i === 1 ? 'User' : `Col${Math.max(1, Math.floor(i / 2))}`;
    const fields = {
      primaryOwner: annotateOwnership(
        { type: ObjectId, ref: parent1 },
        { type: OwnershipType.OWNED_BY, dataSubject: parent1 }
      )
    };
    if (i > 3) {
      const parent2 = `Col${i - 2}`;
      fields.coOwner = annotateOwnership(
        { type: ObjectId, ref: parent2 },
        { type: OwnershipType.SHARED_AMONG, dataSubject: parent2 }
      );
    }
    mongoose.model(`Col${i}`, new Schema(fields));
  }
  return mongoose;
}

function runOfflineBenchmarks() {
  const results = {};

  // Real blog schema (User, Article, Comment)
  const blogMongoose = new Mongoose();
  const { Schema } = blogMongoose;
  blogMongoose.model('User', new Schema({ username: String }));
  blogMongoose.model('Article', new Schema({
    title: String,
    author: annotateOwnership({ type: Schema.Types.ObjectId, ref: 'User' }, { type: 'OWNED_BY', dataSubject: 'User' })
  }));
  blogMongoose.model('Comment', new Schema({
    body: String,
    article: annotateOwnership({ type: Schema.Types.ObjectId, ref: 'Article' }, { type: 'OWNED_BY', dataSubject: 'Article' })
  }));

  results.blog3Models = {
    buildGraph: benchSync(() => new DOGBuilder(blogMongoose).build()),
    buildInferTranslate: benchSync(() => {
      const dog = new DOGBuilder(blogMongoose).build();
      buildOwnershipMap(dog);
      const translator = new PolicyTranslator(dog);
      translator.generateAccessControlRego();
      translator.generateSARPolicies();
    })
  };

  // Extended 6-model schema
  const { mongoose: extMongoose } = buildEvaluationDOG();
  results.extended6Models = {
    buildGraph: benchSync(() => new DOGBuilder(extMongoose).build()),
    buildInferTranslate: benchSync(() => {
      const dog = new DOGBuilder(extMongoose).build();
      buildOwnershipMap(dog);
      const translator = new PolicyTranslator(dog);
      translator.generateAccessControlRego();
      translator.generateSARPolicies();
    })
  };

  // Scaling by chain depth
  results.chainDepthScaling = {};
  for (const depth of [2, 4, 8, 16]) {
    const m = buildSyntheticChainMongoose(depth);
    results.chainDepthScaling[`depth_${depth}`] = benchSync(() => {
      const dog = new DOGBuilder(m).build();
      buildOwnershipMap(dog);
      const translator = new PolicyTranslator(dog);
      translator.generateAccessControlRego();
      translator.generateSARPolicies();
    }, { warmup: 10, iterations: 80 });
  }

  // Scaling by DAG size
  results.dagSizeScaling = {};
  for (const count of [10, 25, 50]) {
    const m = buildSyntheticDagMongoose(count);
    results.dagSizeScaling[`models_${count}`] = benchSync(() => {
      const dog = new DOGBuilder(m).build();
      buildOwnershipMap(dog);
      const translator = new PolicyTranslator(dog);
      translator.generateAccessControlRego();
      translator.generateSARPolicies();
    }, { warmup: 5, iterations: 40 });
  }

  return results;
}

// ---------------------------------------------------------------------------
// 2. End-to-End Express HTTP Benchmark across 5 Systems
// ---------------------------------------------------------------------------

const BENCH_USER_COUNT = 1000;

function createBenchmarkPolicyData(numBenchUsers = BENCH_USER_COUNT) {
  const data = createEvaluationPolicyData();
  for (let i = 0; i < numBenchUsers; i++) {
    const p = `bench-${i}`;
    const ent = `entity-bench-${i}`;
    data.principals[p] = { entity: ent, role: 'member' };
    data.entities[ent] = { roles: ['Data Subject'] };
    data.consents[ent] = { purposes: ['blog_core'] };
  }
  return data;
}

function seedBenchmarkCorpus(numBenchUsers = BENCH_USER_COUNT) {
  const store = seedEvaluationStore();
  // Dedicated benchmark article + 20 valid comments owned by Alice (both directly & transitively)
  store.insertSync('Article', {
    _id: 'art-bench-alice',
    slug: 'art-bench-alice',
    title: 'Benchmark Article',
    body: 'Benchmark body',
    author: 'u-alice'
  });
  for (let i = 0; i < 20; i++) {
    store.insertSync('Comment', {
      _id: `bench-cmt-${i}`,
      body: `Bench comment ${i}`,
      author: 'u-alice',
      article: 'art-bench-alice'
    });
  }
  store.insertSync('Reaction', {
    _id: 'bench-rxn-0',
    emoji: '+1',
    comment: 'bench-cmt-0'
  });

  // Scale synthetic userbase to 1,000 additional users (16,000 extra docs:
  // 1,000 Users + 5,000 Articles + 10,000 Comments + 1,000 Reactions = 17,000 docs)
  for (let u = 0; u < numBenchUsers; u++) {
    const uid = `u-bench-${u}`;
    store.insertSync('User', {
      _id: uid,
      username: `bench${u}`,
      rulekeeperEntity: `entity-bench-${u}`
    });
    for (let a = 0; a < 5; a++) {
      const aid = `art-bench-${u}-${a}`;
      store.insertSync('Article', {
        _id: aid,
        slug: aid,
        title: `Bench Article ${u}-${a}`,
        body: `Article body ${u}-${a}`,
        author: uid
      });
      for (let c = 0; c < 2; c++) {
        const cid = `cmt-bench-${u}-${a}-${c}`;
        store.insertSync('Comment', {
          _id: cid,
          body: `Comment ${u}-${a}-${c}`,
          author: uid,
          article: aid
        });
      }
    }
    store.insertSync('Reaction', {
      _id: `rxn-bench-${u}-0`,
      emoji: '+1',
      comment: `cmt-bench-${u}-0-0`
    });
  }

  // Build matching K9dbFacsimile populated with valid (non-dangling) records
  const k9db = new K9dbFacsimile({ subjectModel: 'User' });
  const { graph, descriptorsByModel } = buildEvaluationDOG();
  k9db.registerFromDOG(graph);
  for (const u of store.collections.get('User').values()) k9db.insertSync('User', u);
  for (const a of store.collections.get('Article').values()) {
    if (a.author !== 'u-missing') k9db.insertSync('Article', a);
  }
  for (const c of store.collections.get('Comment').values()) {
    if (c.article && c.article !== 'art-missing') k9db.insertSync('Comment', c);
  }
  for (const r of store.collections.get('Reaction').values()) {
    if (r.comment !== 'cmt-dangling') k9db.insertSync('Reaction', r);
  }
  for (const s of store.collections.get('SharedDraft').values()) {
    if (s.authors.length > 0) k9db.insertSync('SharedDraft', s);
  }
  for (const an of store.collections.get('Annotation').values()) {
    if (!an.readers.includes('u-missing')) k9db.insertSync('Annotation', an);
  }

  return { store, k9db, descriptorsByModel };
}

function createExpressAppForMode(mode, { store, k9db, descriptorsByModel, policyManager, jwtSecret }) {
  const app = express();
  app.use(express.json());
  const requestAls = new AsyncLocalStorage();

  // Shared JWT authentication across all 5 systems for apples-to-apples comparison
  app.use((req, res, next) => {
    const token = /^Bearer (\S+)$/i.exec(req.get('authorization') || '')?.[1];
    try {
      const claims = jwt.verify(token || '', jwtSecret, { algorithms: ['HS256'] });
      req.principal = claims.sub;
      req.userId = claims.uid;
      next();
    } catch {
      res.sendStatus(401);
    }
  });

  const tableMap = { Article: 'articles', Comment: 'comments', Reaction: 'reactions' };
  const recordPolicy = (mode === 'dog_rulekeeper') ? createRecordPolicy(policyManager) : null;

  // Manual RuleKeeper uses 1-hop `personal_data_tables` (with `comments.column = 'author'`
  // as in original RuleKeeper's Comment.js), and requires custom manual lookups for 3-hop Reaction.
  let manualPolicyManager = policyManager;
  if (mode === 'manual_rulekeeper') {
    const manualData = createBenchmarkPolicyData();
    manualData.personal_data_tables = manualData.personal_data_tables.map(t =>
      t.table === 'comments' ? { table: 'comments', column: 'author' } : t
    );
    manualPolicyManager = new LocalPolicyManager(manualData);
  }
  const manualMw = (mode === 'manual_rulekeeper')
    ? createManualRuleKeeperMiddleware({ policyManager: manualPolicyManager, store })
    : null;

  const findById = (col, id) => store.findById(col, id);
  const toEntityId = async ({ model, id }) => {
    const u = await store.findById(model, id);
    return u && (u.rulekeeperEntity ?? String(u._id));
  };

  function wrap(operation, handler) {
    return (req, res, next) => {
      if (mode === 'dog_rulekeeper') {
        return requestAls.run({ principal: req.principal, operation }, () => handler(req, res).catch(next));
      }
      return Promise.resolve().then(() => handler(req, res)).catch(next);
    };
  }

  async function enforceSingleRead(req, collection, operation, doc) {
    if (!doc) return { status: 404 };
    const table = tableMap[collection];

    if (mode === 'baseline_mern') {
      return { status: 200, doc };
    }
    if (mode === 'manual_rulekeeper') {
      if (collection === 'Reaction') {
        // Original RuleKeeper cannot express 3-hop ownership in personal_data_tables;
        // a developer must manually resolve parent references before calling data_transfer.
        if (!manualPolicyManager.evaluateAccessControl(req.principal, operation)) return { status: 403 };
        const cmt = await store.findById('Comment', doc.comment);
        const art = cmt ? await store.findById('Article', cmt.article) : null;
        const usr = art ? await store.findById('User', art.author) : null;
        if (!usr) return { status: 403 };
        const entity = usr.rulekeeperEntity ?? String(usr._id);
        const ctx = manualPolicyManager.getPrincipalContext(req.principal);
        if (ctx.roles?.includes('Data Subject') && entity !== ctx.entity) return { status: 403 };
        const ok = manualPolicyManager.evaluateDataTransferControl(
          req.principal, operation, collectFlatKeys(doc), table, { key: 'principal', list: [entity] }
        );
        return ok ? { status: 200, doc } : { status: 403 };
      }
      const res = await manualMw.evaluateQuery({
        principal: req.principal, operation, collection, table, records: doc, filter: { _id: doc._id }
      });
      return res.allowed ? { status: 200, doc } : { status: 403 };
    }
    if (mode === 'dog_rulekeeper') {
      const ctx = requestAls.getStore();
      const auth = recordPolicy.authorizeOperation(ctx, { collection: { name: table } }, { mongooseCollection: { name: table } });
      if (!auth) return { status: 403 };
      const ok = await recordPolicy.authorizeRecord({
        authorization: auth,
        model: collection,
        document: doc,
        descriptors: descriptorsByModel.get(collection),
        findById,
        toEntityId
      });
      return ok ? { status: 200, doc } : { status: 403 };
    }
    if (mode === 'k9db_native') {
      // K9db shard read already restricted to req.userId shard
      return { status: 200, doc };
    }
    if (mode === 'k9db_plus_rulekeeper') {
      if (!policyManager.evaluateAccessControl(req.principal, operation)) return { status: 403 };
      const entities = [];
      for (const ownerId of doc.owners) {
        const u = await k9db.getById('User', ownerId);
        if (!u?.doc) return { status: 403 };
        entities.push(u.doc.rulekeeperEntity ?? String(u.doc._id));
      }
      const transferOk = policyManager.evaluateDataTransferControl(
        req.principal, operation, collectFlatKeys(doc.doc), table, { key: 'principal', list: entities }
      );
      return transferOk ? { status: 200, doc: doc.doc } : { status: 403 };
    }
    throw new Error(`Unknown mode ${mode}`);
  }

  // Point reads: 1-hop Article, 2-hop Comment, 3-hop Reaction
  for (const [routePath, collection, op] of [
    ['/articles/:id', 'Article', 'GET /articles/:id'],
    ['/comments/:id', 'Comment', 'GET /comments/:id'],
    ['/reactions/:id', 'Reaction', 'GET /reactions/:id']
  ]) {
    app.get(routePath, wrap(op, async (req, res) => {
      if (mode === 'k9db_native' || mode === 'k9db_plus_rulekeeper') {
        const hit = await k9db.getById(collection, req.params.id, req.userId);
        if (!hit) return res.sendStatus(403);
        const verdict = await enforceSingleRead(req, collection, op, mode === 'k9db_native' ? hit.doc : hit);
        return verdict.status === 200 ? res.json(verdict.doc) : res.sendStatus(verdict.status);
      }
      const doc = await store.findById(collection, req.params.id);
      const verdict = await enforceSingleRead(req, collection, op, doc);
      return verdict.status === 200 ? res.json(verdict.doc) : res.sendStatus(verdict.status);
    }));
  }

  // List 20 comments on Alice's benchmark article
  app.get('/comments', wrap('GET /comments/:id', async (req, res) => {
    const filter = { article: 'art-bench-alice' };
    if (mode === 'k9db_native' || mode === 'k9db_plus_rulekeeper') {
      const rows = (await k9db.scanBySubject('Comment', req.userId, filter)).slice(0, 20);
      if (mode === 'k9db_plus_rulekeeper') {
        if (!policyManager.evaluateAccessControl(req.principal, 'GET /comments/:id')) return res.sendStatus(403);
        const ctx = policyManager.getPrincipalContext(req.principal);
        for (const row of rows) {
          const ok = policyManager.evaluateDataTransferControl(
            req.principal, 'GET /comments/:id', collectFlatKeys(row), 'comments', { key: 'principal', list: [ctx.entity] }
          );
          if (!ok) return res.sendStatus(403);
        }
      }
      return res.json({ count: rows.length });
    }

    const rows = (await store.find('Comment', filter)).slice(0, 20);
    if (mode === 'baseline_mern') return res.json({ count: rows.length });

    if (mode === 'manual_rulekeeper') {
      const verdict = await manualMw.evaluateQuery({
        principal: req.principal, operation: 'GET /comments/:id', collection: 'Comment',
        table: 'comments', records: rows, filter
      });
      return verdict.allowed ? res.json({ count: rows.length }) : res.sendStatus(403);
    }

    // DOG + RuleKeeper evaluates every returned record via OwnerResolver
    const ctx = requestAls.getStore();
    const auth = recordPolicy.authorizeOperation(ctx, { collection: { name: 'comments' } }, { mongooseCollection: { name: 'comments' } });
    if (!auth) return res.sendStatus(403);
    const descs = descriptorsByModel.get('Comment');
    for (const row of rows) {
      const ok = await recordPolicy.authorizeRecord({
        authorization: auth, model: 'Comment', document: row, descriptors: descs, findById, toEntityId
      });
      if (!ok) return res.sendStatus(403);
    }
    return res.json({ count: rows.length });
  }));

  // Write: Create comment (2-hop ownership check)
  let writeSeq = 0;
  app.post('/comments', wrap('POST /comments', async (req, res) => {
    const newDoc = {
      _id: `dyn-cmt-${++writeSeq}`,
      body: req.body.body || 'hello',
      author: req.userId,
      article: req.body.article
    };

    if (mode === 'baseline_mern') {
      await store.insert('Comment', newDoc);
      return res.status(201).json(newDoc);
    }
    if (mode === 'manual_rulekeeper') {
      const verdict = await manualMw.evaluateQuery({
        principal: req.principal, operation: 'POST /comments', collection: 'Comment',
        table: 'comments', records: newDoc, filter: { _id: newDoc._id }
      });
      if (!verdict.allowed && verdict.reason === 'access_control_denied') return res.sendStatus(403);
      await store.insert('Comment', newDoc);
      return res.status(201).json(newDoc);
    }
    if (mode === 'dog_rulekeeper') {
      const ctx = requestAls.getStore();
      const auth = recordPolicy.authorizeOperation(ctx, { collection: { name: 'comments' } }, { mongooseCollection: { name: 'comments' } });
      if (!auth) return res.sendStatus(403);
      const descs = descriptorsByModel.get('Comment');
      // Pre-write check + insert + post-write verify (mirrors RuleKeeperWriteService)
      const preOk = await recordPolicy.authorizeRecord({
        authorization: auth, model: 'Comment', document: newDoc, descriptors: descs, findById, toEntityId
      });
      if (!preOk) return res.sendStatus(403);
      const saved = await store.insert('Comment', newDoc);
      const postOk = await recordPolicy.authorizeRecord({
        authorization: auth, model: 'Comment', document: saved, descriptors: descs, findById, toEntityId
      });
      if (!postOk) {
        await store.deleteById('Comment', saved._id);
        return res.sendStatus(403);
      }
      return res.status(201).json(saved);
    }
    if (mode === 'k9db_native' || mode === 'k9db_plus_rulekeeper') {
      if (mode === 'k9db_plus_rulekeeper') {
        if (!policyManager.evaluateAccessControl(req.principal, 'POST /comments')) return res.sendStatus(403);
        const ctx = policyManager.getPrincipalContext(req.principal);
        const ok = policyManager.evaluateDataTransferControl(
          req.principal, 'POST /comments', collectFlatKeys(newDoc), 'comments', { key: 'principal', list: [ctx.entity] }
        );
        if (!ok) return res.sendStatus(403);
      }
      const inserted = await k9db.insert('Comment', newDoc);
      if (!inserted.owners.includes(req.userId)) {
        await k9db.deleteById('Comment', newDoc._id);
        return res.sendStatus(403);
      }
      return res.status(201).json(inserted.doc);
    }
    return res.sendStatus(500);
  }));

  // Write: Update comment (2-hop ownership check)
  app.put('/comments/:id', wrap('PUT /comments/:id', async (req, res) => {
    if (mode === 'baseline_mern') {
      const updated = await store.updateById('Comment', req.params.id, { body: req.body.body });
      return updated ? res.json(updated) : res.sendStatus(404);
    }
    if (mode === 'manual_rulekeeper') {
      const existing = await store.findById('Comment', req.params.id);
      if (!existing) return res.sendStatus(404);
      await manualMw.evaluateQuery({
        principal: req.principal, operation: 'PUT /comments/:id', collection: 'Comment',
        table: 'comments', records: existing, filter: { _id: existing._id }
      });
      const updated = await store.updateById('Comment', req.params.id, { body: req.body.body });
      return res.json(updated);
    }
    if (mode === 'dog_rulekeeper') {
      const ctx = requestAls.getStore();
      const auth = recordPolicy.authorizeOperation(ctx, { collection: { name: 'comments' } }, { mongooseCollection: { name: 'comments' } });
      if (!auth) return res.sendStatus(403);
      const descs = descriptorsByModel.get('Comment');
      const existing = await store.findById('Comment', req.params.id);
      if (!existing) return res.sendStatus(404);
      const preOk = await recordPolicy.authorizeRecord({
        authorization: auth, model: 'Comment', document: existing, descriptors: descs, findById, toEntityId
      });
      if (!preOk) return res.sendStatus(403);
      const proposed = { ...existing, body: req.body.body };
      const propOk = await recordPolicy.authorizeRecord({
        authorization: auth, model: 'Comment', document: proposed, descriptors: descs, findById, toEntityId
      });
      if (!propOk) return res.sendStatus(403);
      const saved = await store.updateById('Comment', req.params.id, { body: req.body.body });
      return res.json(saved);
    }
    if (mode === 'k9db_native' || mode === 'k9db_plus_rulekeeper') {
      const updated = await k9db.updateById('Comment', req.params.id, { body: req.body.body }, req.userId);
      if (!updated) return res.sendStatus(403);
      if (mode === 'k9db_plus_rulekeeper') {
        if (!policyManager.evaluateAccessControl(req.principal, 'PUT /comments/:id')) return res.sendStatus(403);
        const ctx = policyManager.getPrincipalContext(req.principal);
        const ok = policyManager.evaluateDataTransferControl(
          req.principal, 'PUT /comments/:id', collectFlatKeys(updated.doc), 'comments', { key: 'principal', list: [ctx.entity] }
        );
        if (!ok) return res.sendStatus(403);
      }
      return res.json(updated.doc);
    }
    return res.sendStatus(500);
  }));

  app.use((err, req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });

  return app;
}

function httpCall(agent, port, method, reqPath, headers, bodyStr) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method,
      agent,
      headers: bodyStr
        ? { ...headers, 'Content-Length': Buffer.byteLength(bodyStr) }
        : headers
    }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

async function runHttpBenchmarks() {
  const jwtSecret = 'benchmark-secret-key-at-least-32-bytes-long!';
  const aliceToken = jwt.sign({ uid: 'u-alice' }, jwtSecret, { subject: 'alice', expiresIn: '1h' });
  const benchTokens = Array.from({ length: BENCH_USER_COUNT }, (_, i) =>
    jwt.sign({ uid: `u-bench-${i}` }, jwtSecret, { subject: `bench-${i}`, expiresIn: '1h' })
  );
  const policyManager = new LocalPolicyManager(createBenchmarkPolicyData());

  const modes = [
    'baseline_mern',
    'manual_rulekeeper',
    'dog_rulekeeper',
    'k9db_native',
    'k9db_plus_rulekeeper'
  ];

  const workloads = [
    {
      name: 'read_1hop_article', method: 'GET', iterations: 250, concurrency: 1,
      reqFor: seq => ({ path: `/articles/art-bench-${seq % BENCH_USER_COUNT}-0`, token: benchTokens[seq % BENCH_USER_COUNT] })
    },
    {
      name: 'read_2hop_comment', method: 'GET', iterations: 250, concurrency: 1,
      reqFor: seq => ({ path: `/comments/cmt-bench-${seq % BENCH_USER_COUNT}-0-0`, token: benchTokens[seq % BENCH_USER_COUNT] })
    },
    {
      name: 'read_3hop_reaction', method: 'GET', iterations: 250, concurrency: 1,
      reqFor: seq => ({ path: `/reactions/rxn-bench-${seq % BENCH_USER_COUNT}-0`, token: benchTokens[seq % BENCH_USER_COUNT] })
    },
    {
      name: 'list_20_comments', method: 'GET', iterations: 150, concurrency: 1,
      reqFor: () => ({ path: '/comments', token: aliceToken })
    },
    {
      name: 'write_create_2hop', method: 'POST', iterations: 150, concurrency: 1,
      reqFor: seq => ({
        path: '/comments',
        token: benchTokens[seq % BENCH_USER_COUNT],
        body: { article: `art-bench-${seq % BENCH_USER_COUNT}-0`, body: 'bench' }
      })
    },
    {
      name: 'write_update_2hop', method: 'PUT', iterations: 150, concurrency: 1,
      reqFor: seq => ({
        path: `/comments/cmt-bench-${seq % BENCH_USER_COUNT}-0-0`,
        token: benchTokens[seq % BENCH_USER_COUNT],
        body: { body: 'updated' }
      })
    },
    {
      name: 'concurrent_8_read_2hop', method: 'GET', iterations: 320, concurrency: 8,
      reqFor: seq => ({ path: `/comments/cmt-bench-${seq % BENCH_USER_COUNT}-0-0`, token: benchTokens[seq % BENCH_USER_COUNT] })
    }
  ];

  const byMode = {};
  let corpusStats = null;

  for (const mode of modes) {
    const corpus = seedBenchmarkCorpus();
    if (!corpusStats) {
      let totalDocs = 0;
      for (const col of corpus.store.collections.values()) totalDocs += col.size;
      corpusStats = {
        syntheticDataSubjects: corpus.store.collections.get('User').size,
        totalPrincipals: Object.keys(policyManager.data.principals).length,
        totalDocuments: totalDocs
      };
    }
    const app = createExpressAppForMode(mode, { ...corpus, policyManager, jwtSecret });
    const server = await new Promise((resolve, reject) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
      s.once('error', reject);
    });
    const port = server.address().port;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 16 });

    byMode[mode] = {};
    try {
      for (const w of workloads) {
        corpus.store.resetQueryCount();
        corpus.k9db.resetStorageOps();

        const warmupCount = 40;
        let seq = 0;
        const stats = await benchAsync(async () => {
          const { path: reqPath, token, body } = w.reqFor(seq++);
          const bodyStr = body ? JSON.stringify(body) : null;
          const status = await httpCall(agent, port, w.method, reqPath, {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          }, bodyStr);
          if (status >= 400) {
            throw new Error(`Unexpected status ${status} on ${mode} ${w.name}`);
          }
        }, { warmup: warmupCount, iterations: w.iterations, concurrency: w.concurrency });

        const totalOps = (mode === 'k9db_native' || mode === 'k9db_plus_rulekeeper')
          ? corpus.k9db.storageOps
          : corpus.store.queryCount;
        const avgDbQueriesPerReq = round3(totalOps / (warmupCount + w.iterations));

        byMode[mode][w.name] = {
          ...stats,
          avgDbQueriesPerReq,
          projectedMsAt0_5msRtt: round3(stats.meanMs + avgDbQueriesPerReq * 0.5),
          projectedMsAt2_0msRtt: round3(stats.meanMs + avgDbQueriesPerReq * 2.0)
        };
      }
    } finally {
      agent.destroy();
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
  }

  // Compute relative ratios vs Baseline MERN and vs K9db Facsimile
  const comparisons = {};
  for (const w of workloads) {
    const base = byMode.baseline_mern[w.name];
    const dog = byMode.dog_rulekeeper[w.name];
    const manual = byMode.manual_rulekeeper[w.name];
    const k9 = byMode.k9db_native[w.name];
    const k9rk = byMode.k9db_plus_rulekeeper[w.name];

    comparisons[w.name] = {
      baselineMeanMs: base.meanMs,
      manualMeanMs: manual.meanMs,
      dogMeanMs: dog.meanMs,
      k9dbNativeMeanMs: k9.meanMs,
      k9dbPlusRkMeanMs: k9rk.meanMs,
      dogOverheadVsBaselinePct: round3(((dog.meanMs - base.meanMs) / base.meanMs) * 100),
      dogRatioVsK9dbNative: round3(dog.meanMs / k9.meanMs),
      dogRatioVsK9dbPlusRk: round3(dog.meanMs / k9rk.meanMs),
      dogDbQueries: dog.avgDbQueriesPerReq,
      k9dbDbQueries: k9.avgDbQueriesPerReq,
      projectedRatioAt0_5msRtt: round3(dog.projectedMsAt0_5msRtt / k9.projectedMsAt0_5msRtt),
      projectedRatioAt2_0msRtt: round3(dog.projectedMsAt2_0msRtt / k9.projectedMsAt2_0msRtt)
    };
  }

  return { corpusStats, byMode, comparisons };
}

// ---------------------------------------------------------------------------
// 2b. Pure In-Process Enforcement Micro-Benchmark (zero TCP/JWT noise, µs)
// ---------------------------------------------------------------------------

async function runInProcessBenchmarks() {
  const policyManager = new LocalPolicyManager(createBenchmarkPolicyData());
  const manualData = createBenchmarkPolicyData();
  manualData.personal_data_tables = manualData.personal_data_tables.map(t =>
    t.table === 'comments' ? { table: 'comments', column: 'author' } : t
  );
  const manualPolicyManager = new LocalPolicyManager(manualData);

  const { store, k9db, descriptorsByModel } = seedBenchmarkCorpus();
  const manualMw = createManualRuleKeeperMiddleware({ policyManager: manualPolicyManager, store });
  const recordPolicy = createRecordPolicy(policyManager);
  const findById = (col, id) => store.findById(col, id);
  const toEntityId = async ({ model, id }) => (await store.findById(model, id))?.rulekeeperEntity;

  const ops = [
    {
      name: 'read_1hop_article', collection: 'Article', table: 'articles', op: 'GET /articles/:id',
      targetFor: seq => ({ id: `art-bench-${seq % BENCH_USER_COUNT}-0`, principal: `bench-${seq % BENCH_USER_COUNT}`, uid: `u-bench-${seq % BENCH_USER_COUNT}` })
    },
    {
      name: 'read_2hop_comment', collection: 'Comment', table: 'comments', op: 'GET /comments/:id',
      targetFor: seq => ({ id: `cmt-bench-${seq % BENCH_USER_COUNT}-0-0`, principal: `bench-${seq % BENCH_USER_COUNT}`, uid: `u-bench-${seq % BENCH_USER_COUNT}` })
    },
    {
      name: 'read_3hop_reaction', collection: 'Reaction', table: 'reactions', op: 'GET /reactions/:id',
      targetFor: seq => ({ id: `rxn-bench-${seq % BENCH_USER_COUNT}-0`, principal: `bench-${seq % BENCH_USER_COUNT}`, uid: `u-bench-${seq % BENCH_USER_COUNT}` })
    }
  ];

  const results = {};
  for (const item of ops) {
    const iter = 600;
    const warm = 80;

    let s1 = 0;
    const baseline = await benchAsync(async () => {
      const t = item.targetFor(s1++);
      await store.findById(item.collection, t.id);
    }, { warmup: warm, iterations: iter });

    let s2 = 0;
    const manual = await benchAsync(async () => {
      const t = item.targetFor(s2++);
      const doc = await store.findById(item.collection, t.id);
      if (item.collection === 'Reaction') {
        manualPolicyManager.evaluateAccessControl(t.principal, item.op);
        const c = await store.findById('Comment', doc.comment);
        const a = await store.findById('Article', c.article);
        const u = await store.findById('User', a.author);
        manualPolicyManager.evaluateDataTransferControl(t.principal, item.op, collectFlatKeys(doc), item.table, { key: 'principal', list: [u.rulekeeperEntity] });
      } else {
        await manualMw.evaluateQuery({
          principal: t.principal, operation: item.op, collection: item.collection, table: item.table, records: doc, filter: { _id: doc._id }
        });
      }
    }, { warmup: warm, iterations: iter });

    const descs = descriptorsByModel.get(item.collection);
    let s3 = 0;
    const dog = await benchAsync(async () => {
      const t = item.targetFor(s3++);
      const auth = recordPolicy.authorizeOperation(
        { principal: t.principal, operation: item.op },
        { collection: { name: item.table } },
        { mongooseCollection: { name: item.table } }
      );
      const doc = await store.findById(item.collection, t.id);
      await recordPolicy.authorizeRecord({
        authorization: auth, model: item.collection, document: doc, descriptors: descs, findById, toEntityId
      });
    }, { warmup: warm, iterations: iter });

    let s4 = 0;
    const k9Native = await benchAsync(async () => {
      const t = item.targetFor(s4++);
      await k9db.getById(item.collection, t.id, t.uid);
    }, { warmup: warm, iterations: iter });

    let s5 = 0;
    const k9PlusRk = await benchAsync(async () => {
      const t = item.targetFor(s5++);
      policyManager.evaluateAccessControl(t.principal, item.op);
      const hit = await k9db.getById(item.collection, t.id, t.uid);
      const u = await k9db.getById('User', hit.owners[0]);
      policyManager.evaluateDataTransferControl(
        t.principal, item.op, collectFlatKeys(hit.doc), item.table, { key: 'principal', list: [u.doc.rulekeeperEntity] }
      );
    }, { warmup: warm, iterations: iter });

    results[item.name] = {
      baselineUs: baseline.meanUs,
      manualRkUs: manual.meanUs,
      dogRkUs: dog.meanUs,
      k9dbNativeUs: k9Native.meanUs,
      k9dbPlusRkUs: k9PlusRk.meanUs,
      dogVsBaselineX: round3(dog.meanUs / Math.max(baseline.meanUs, 0.01)),
      dogVsK9dbNativeX: round3(dog.meanUs / Math.max(k9Native.meanUs, 0.01)),
      dogVsK9dbPlusRkX: round3(dog.meanUs / Math.max(k9PlusRk.meanUs, 0.01))
    };
  }
  return results;
}

// ---------------------------------------------------------------------------
// 3. Micro-benchmarks: Hop Depth Scaling, List Size Scaling, and GDPR SARs
// ---------------------------------------------------------------------------

async function runScalingMicroBenchmarks() {
  const policyManager = createConfiguredPolicyManager();

  // A. Hop Depth 1..5: DOG resolveOwners vs K9db O(1) shard getById
  const hopScaling = {};
  for (const depth of [1, 2, 3, 4, 5]) {
    const store = new AsyncDocumentStore();
    const k9db = new K9dbFacsimile({ subjectModel: 'User' });
    const mongoose = new Mongoose();
    const { Schema } = mongoose;
    const { ObjectId } = Schema.Types;

    mongoose.model('User', new Schema({ rulekeeperEntity: String }));
    k9db.registerCollection('User', []);
    store.insertSync('User', { _id: 'u-alice', rulekeeperEntity: 'entity-alice' });
    k9db.insertSync('User', { _id: 'u-alice', rulekeeperEntity: 'entity-alice' });

    for (let h = 1; h <= depth; h++) {
      const target = h === 1 ? 'User' : `Hop${h - 1}`;
      const col = `Hop${h}`;
      mongoose.model(col, new Schema({
        parent: annotateOwnership({ type: ObjectId, ref: target }, { type: 'OWNED_BY', dataSubject: target })
      }));
      k9db.registerCollection(col, [{ field: 'parent', target, type: 'OWNED_BY', onDelete: 'CASCADE' }]);
      const doc = { _id: `id-${h}`, parent: h === 1 ? 'u-alice' : `id-${h - 1}` };
      store.insertSync(col, doc);
      k9db.insertSync(col, doc);
    }

    const leafModel = `Hop${depth}`;
    const graph = new DOGBuilder(mongoose).build();
    const descriptors = descriptorsFromLocalDOG(leafModel, inferOwners(graph, leafModel), new Set(['User']));
    const leafDoc = await store.findById(leafModel, `id-${depth}`);
    const findById = (m, id) => store.findById(m, id);

    store.resetQueryCount();
    const dogStats = await benchAsync(async () => {
      await resolveOwners({ model: leafModel, document: leafDoc, descriptors, findById });
    }, { warmup: 30, iterations: 300 });
    const dogLookupsPerCall = round3(store.queryCount / 330);

    k9db.resetStorageOps();
    const k9Stats = await benchAsync(async () => {
      await k9db.getById(leafModel, `id-${depth}`, 'u-alice');
    }, { warmup: 30, iterations: 300 });
    const k9LookupsPerCall = round3(k9db.storageOps / 330);

    hopScaling[`hops_${depth}`] = {
      dogResolveMeanMs: dogStats.meanMs,
      dogDbLookups: dogLookupsPerCall,
      k9dbReadMeanMs: k9Stats.meanMs,
      k9dbDbLookups: k9LookupsPerCall,
      cpuRatioDogVsK9db: round3(dogStats.meanMs / Math.max(k9Stats.meanMs, 0.0001)),
      projectedRatioAt0_5msRtt: round3((dogStats.meanMs + dogLookupsPerCall * 0.5) / (k9Stats.meanMs + k9LookupsPerCall * 0.5))
    };
  }

  // B. List Size Scaling (N = 1, 10, 25, 50, 100 comments on Alice's articles)
  const listScaling = {};
  const { graph, descriptorsByModel } = buildEvaluationDOG();
  const commentDescs = descriptorsByModel.get('Comment');
  const recordPolicy = createRecordPolicy(policyManager);

  for (const count of [1, 10, 25, 50, 100]) {
    const store = seedEvaluationStore();
    const k9db = new K9dbFacsimile({ subjectModel: 'User' });
    k9db.registerFromDOG(graph);
    for (const u of store.collections.get('User').values()) k9db.insertSync('User', u);
    for (const a of store.collections.get('Article').values()) {
      if (a.author !== 'u-missing') k9db.insertSync('Article', a);
    }

    const listDocs = [];
    for (let i = 0; i < count; i++) {
      const doc = { _id: `scale-cmt-${i}`, body: `body ${i}`, author: 'u-alice', article: 'art-alice-1' };
      store.insertSync('Comment', doc);
      k9db.insertSync('Comment', doc);
      listDocs.push(doc);
    }

    const findById = (m, id) => store.findById(m, id);
    const toEntityId = async ({ model, id }) => (await store.findById(model, id))?.rulekeeperEntity;
    const auth = recordPolicy.authorizeOperation(
      { principal: 'alice', operation: 'GET /comments/:id' },
      { collection: { name: 'comments' } },
      { mongooseCollection: { name: 'comments' } }
    );

    store.resetQueryCount();
    const dogListStats = await benchAsync(async () => {
      for (const d of listDocs) {
        await recordPolicy.authorizeRecord({
          authorization: auth, model: 'Comment', document: d, descriptors: commentDescs, findById, toEntityId
        });
      }
    }, { warmup: 10, iterations: 100 });
    const dogDbLookups = round3(store.queryCount / 110);

    k9db.resetStorageOps();
    const k9ListStats = await benchAsync(async () => {
      await k9db.scanBySubject('Comment', 'u-alice', { article: 'art-alice-1' });
    }, { warmup: 10, iterations: 100 });
    const k9dbDbLookups = round3(k9db.storageOps / 110);

    listScaling[`records_${count}`] = {
      dogListMeanMs: dogListStats.meanMs,
      dogDbLookups,
      k9dbScanMeanMs: k9ListStats.meanMs,
      k9dbDbLookups,
      cpuRatioDogVsK9db: round3(dogListStats.meanMs / Math.max(k9ListStats.meanMs, 0.0001)),
      projectedRatioAt0_5msRtt: round3((dogListStats.meanMs + dogDbLookups * 0.5) / (k9ListStats.meanMs + k9dbDbLookups * 0.5))
    };
  }

  // C. GDPR SAR (ACCESS + FORGET) for a data subject in a 1000-user database
  const sarBaseStore = new AsyncDocumentStore();
  const sarBaseK9 = new K9dbFacsimile({ subjectModel: 'User' });
  sarBaseK9.registerFromDOG(graph);

  const numUsers = 200;
  for (let u = 0; u < numUsers; u++) {
    const uid = `u-${u}`;
    const userDoc = { _id: uid, username: `user${u}`, rulekeeperEntity: `ent-${u}` };
    sarBaseStore.insertSync('User', userDoc);
    sarBaseK9.insertSync('User', userDoc);
    for (let a = 0; a < 5; a++) {
      const aid = `art-${u}-${a}`;
      const artDoc = { _id: aid, title: `T${a}`, body: `B${a}`, author: uid };
      sarBaseStore.insertSync('Article', artDoc);
      sarBaseK9.insertSync('Article', artDoc);
      for (let c = 0; c < 3; c++) {
        const cid = `cmt-${u}-${a}-${c}`;
        const cmtDoc = { _id: cid, body: `C${c}`, author: uid, article: aid };
        sarBaseStore.insertSync('Comment', cmtDoc);
        sarBaseK9.insertSync('Comment', cmtDoc);
      }
    }
  }

  const sarPolicies = new PolicyTranslator(graph).generateSARPolicies();

  // DOG SAR GET (scan unsharded collections by following DOG edges)
  const sarGetDog = await benchAsync(async () => {
    const targetUser = 'u-42';
    const arts = await sarBaseStore.find('Article', { author: targetUser });
    const artIds = arts.map(a => a._id);
    const cmts = await sarBaseStore.find('Comment', { article: { $in: artIds } });
    return { articles: arts.length, comments: cmts.length };
  }, { warmup: 10, iterations: 100 });

  const sarGetK9 = await benchAsync(async () => {
    return sarBaseK9.gdprGet('u-42');
  }, { warmup: 10, iterations: 100 });

  // GDPR FORGET on pre-cloned instances (clone overhead excluded from timing)
  const forgetIterations = 30;
  const forgetWarmup = 5;
  const dogForgetClones = Array.from({ length: forgetWarmup + forgetIterations }, () => sarBaseStore.clone());
  const k9ForgetClones = Array.from({ length: forgetWarmup + forgetIterations }, () => sarBaseK9.clone());

  let dogForgetIdx = 0;
  const sarForgetDog = await benchAsync(async () => {
    const idx = dogForgetIdx++;
    const s = dogForgetClones[idx];
    const targetUser = `u-${idx % numUsers}`;
    const arts = await s.find('Article', { author: targetUser });
    const artIds = arts.map(a => a._id);
    const cmts = await s.find('Comment', { article: { $in: artIds } });
    for (const c of cmts) await s.deleteById('Comment', c._id);
    for (const a of arts) await s.deleteById('Article', a._id);
    await s.deleteById('User', targetUser);
    return sarPolicies;
  }, { warmup: forgetWarmup, iterations: forgetIterations });

  let k9ForgetIdx = 0;
  const sarForgetK9 = await benchAsync(async () => {
    const idx = k9ForgetIdx++;
    return k9ForgetClones[idx].gdprForget(`u-${idx % numUsers}`);
  }, { warmup: forgetWarmup, iterations: forgetIterations });

  return {
    hopScaling,
    listScaling,
    gdprSar: {
      corpusUsers: numUsers,
      corpusTotalDocs: numUsers * (1 + 5 + 15),
      gdprGet: { dogScanMeanMs: sarGetDog.meanMs, k9dbShardMeanMs: sarGetK9.meanMs, ratioDogVsK9db: round3(sarGetDog.meanMs / Math.max(sarGetK9.meanMs, 0.0001)) },
      gdprForget: { dogCascadeMeanMs: sarForgetDog.meanMs, k9dbShardForgetMeanMs: sarForgetK9.meanMs, ratioDogVsK9db: round3(sarForgetDog.meanMs / Math.max(sarForgetK9.meanMs, 0.0001)) }
    }
  };
}

// ---------------------------------------------------------------------------
// Runner & Pretty Printer
// ---------------------------------------------------------------------------

async function runAllBenchmarks() {
  console.log('Running Offline DOG Build & Policy Translation Benchmarks...');
  const offline = runOfflineBenchmarks();

  console.log('Running End-to-End Express HTTP Benchmarks (5 systems)...');
  const httpStats = await runHttpBenchmarks();

  console.log('Running In-Process Enforcement Pipeline Micro-Benchmarks...');
  const inProcess = await runInProcessBenchmarks();

  console.log('Running Hop-Depth, List-Size, and GDPR SAR Scaling Micro-Benchmarks...');
  const scaling = await runScalingMicroBenchmarks();

  console.log('Measuring Developer Effort Metrics...');
  const developerEffort = measureDeveloperEffort();

  const report = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    offline,
    http: httpStats,
    inProcess,
    scaling,
    developerEffort
  };

  const outPath = path.join(__dirname, 'benchmark_results.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  printBenchmarkReport(report, outPath);
  return report;
}

function printBenchmarkReport(report, outPath) {
  console.log('\n========================================================================');
  console.log('                 DS593RK-K9 EVALUATION & BENCHMARK REPORT');
  console.log('========================================================================');

  console.log('\n1. OFFLINE DOG BUILD, INFERENCE & POLICY TRANSLATION LATENCY (ms)');
  console.log(`  Blog (3 models)     build: ${report.offline.blog3Models.buildGraph.meanMs} ms | full infer+translate: ${report.offline.blog3Models.buildInferTranslate.meanMs} ms (p95: ${report.offline.blog3Models.buildInferTranslate.p95Ms} ms)`);
  console.log(`  Extended (6 models) build: ${report.offline.extended6Models.buildGraph.meanMs} ms | full infer+translate: ${report.offline.extended6Models.buildInferTranslate.meanMs} ms (p95: ${report.offline.extended6Models.buildInferTranslate.p95Ms} ms)`);
  for (const [k, v] of Object.entries(report.offline.chainDepthScaling)) {
    console.log(`  Chain ${k.padEnd(10)}    mean: ${String(v.meanMs).padEnd(7)} ms (p95: ${v.p95Ms} ms)`);
  }
  for (const [k, v] of Object.entries(report.offline.dagSizeScaling)) {
    console.log(`  DAG   ${k.padEnd(10)}    mean: ${String(v.meanMs).padEnd(7)} ms (p95: ${v.p95Ms} ms)`);
  }

  const cs = report.http.corpusStats;
  console.log(`\n2. END-TO-END HTTP LATENCY COMPARISON (Express Keep-Alive over 127.0.0.1${cs ? `, ${cs.syntheticDataSubjects} users / ${cs.totalDocuments} docs` : ''})`);
  console.log('Workload               | Base MERN | Manual RK | DOG + RK  | K9db Native | K9db + RK | DOG/K9db | DOG DB Ops | K9db DB Ops | Proj@0.5ms Ratio');
  console.log('-----------------------|-----------|-----------|-----------|-------------|-----------|----------|------------|-------------|-----------------');
  for (const [wName, c] of Object.entries(report.http.comparisons)) {
    console.log(
      `${wName.padEnd(22)} | ${String(c.baselineMeanMs).padStart(7)}ms | ${String(c.manualMeanMs).padStart(7)}ms | ${String(c.dogMeanMs).padStart(7)}ms | ${String(c.k9dbNativeMeanMs).padStart(9)}ms | ${String(c.k9dbPlusRkMeanMs).padStart(7)}ms | ${String(c.dogRatioVsK9dbNative).padStart(6)}x | ${String(c.dogDbQueries).padStart(10)} | ${String(c.k9dbDbQueries).padStart(11)} | ${String(c.projectedRatioAt0_5msRtt).padStart(14)}x`
    );
  }

  console.log('\n2b. PURE IN-PROCESS ENFORCEMENT LATENCY (zero TCP/JWT noise, microseconds)');
  console.log('Workload               | Base MERN | Manual RK | DOG + RK  | K9db Native | K9db + RK | DOG/Base | DOG/K9db Native | DOG/K9db+RK');
  console.log('-----------------------|-----------|-----------|-----------|-------------|-----------|----------|-----------------|------------');
  for (const [wName, r] of Object.entries(report.inProcess)) {
    console.log(
      `${wName.padEnd(22)} | ${String(r.baselineUs).padStart(7)}us | ${String(r.manualRkUs).padStart(7)}us | ${String(r.dogRkUs).padStart(7)}us | ${String(r.k9dbNativeUs).padStart(9)}us | ${String(r.k9dbPlusRkUs).padStart(7)}us | ${String(r.dogVsBaselineX).padStart(6)}x | ${String(r.dogVsK9dbNativeX).padStart(13)}x | ${String(r.dogVsK9dbPlusRkX).padStart(9)}x`
    );
  }

  console.log('\n3. HOP DEPTH SCALING (DOG Lazy Resolution vs. K9db O(1) Shard Lookup)');
  for (const [k, v] of Object.entries(report.scaling.hopScaling)) {
    console.log(`  ${k.padEnd(8)}: DOG ${v.dogResolveMeanMs}ms (${v.dogDbLookups} DB ops) vs K9db ${v.k9dbReadMeanMs}ms (${v.k9dbDbLookups} DB op) -> CPU ${v.cpuRatioDogVsK9db}x | @0.5ms RTT: ${v.projectedRatioAt0_5msRtt}x`);
  }

  console.log('\n4. LIST SIZE SCALING (N records authorized per request)');
  for (const [k, v] of Object.entries(report.scaling.listScaling)) {
    console.log(`  ${k.padEnd(12)}: DOG ${v.dogListMeanMs}ms (${v.dogDbLookups} DB ops) vs K9db ${v.k9dbScanMeanMs}ms (${v.k9dbDbLookups} DB op) -> CPU ${v.cpuRatioDogVsK9db}x | @0.5ms RTT: ${v.projectedRatioAt0_5msRtt}x`);
  }

  console.log('\n5. GDPR SAR LATENCY (200 users, 4,200 docs)');
  const { gdprGet, gdprForget } = report.scaling.gdprSar;
  console.log(`  SAR GET    : DOG scan ${gdprGet.dogScanMeanMs}ms vs K9db shard ${gdprGet.k9dbShardMeanMs}ms (${gdprGet.ratioDogVsK9db}x)`);
  console.log(`  SAR FORGET : DOG cascade ${gdprForget.dogCascadeMeanMs}ms vs K9db shard ${gdprForget.k9dbShardForgetMeanMs}ms (${gdprForget.ratioDogVsK9db}x)`);

  console.log('\n6. DEVELOPER EFFORT METRICS');
  const de = report.developerEffort;
  console.log(`  Blog model annotateOwnership() calls : ${de.blogModels.annotateOwnershipCalls} (~${de.blogModels.annotateOwnershipCalls * de.blogModels.annotationLinesPerEdge} LOC)`);
  console.log(`  Manual policy config entries         : ${de.automationYield.manualPolicyConfigEntries}`);
  console.log(`  Auto-generated Rego lines            : ${de.automationYield.autoGeneratedRegoLines}`);
  console.log(`  Auto-generated SAR manifest lines    : ${de.automationYield.autoGeneratedSarManifestLines}`);

  console.log(`\nFull benchmark JSON written to ${outPath}`);
}

if (require.main === module) {
  runAllBenchmarks().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = {
  runOfflineBenchmarks,
  runHttpBenchmarks,
  runInProcessBenchmarks,
  runScalingMicroBenchmarks,
  runAllBenchmarks
};
