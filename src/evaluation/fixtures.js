'use strict';

/**
 * fixtures.js
 * Shared Mongoose schema definitions (using SchemaAnnotation.annotateOwnership),
 * DOG graph/descriptors builder, RuleKeeper policy data, and configurable
 * async document store for correctness evaluation and latency benchmarks.
 */

const { Mongoose } = require('mongoose');
const { annotateOwnership, OwnershipType, OnDeleteBehavior } = require('../dog/SchemaAnnotation');
const { DOGBuilder } = require('../dog/DOGBuilder');
const { inferOwners } = require('../dog/OwnershipInference');
const { descriptorsFromLocalDOG } = require('../resolver/adapters/LocalDOGAdapter');
const { LocalPolicyManager } = require('./policy-engine');

function waitUs(us) {
  if (!us || us <= 0) return Promise.resolve();
  const ms = us / 1000;
  return new Promise(resolve => setTimeout(resolve, ms));
}

class AsyncDocumentStore {
  /**
   * @param {Object} [options]
   * @param {number} [options.ioDelayUs=0] - Simulated per-query I/O latency in microseconds
   */
  constructor({ ioDelayUs = 0 } = {}) {
    this.ioDelayUs = ioDelayUs;
    this.collections = new Map();
    this.queryCount = 0;
  }

  _col(name) {
    if (!this.collections.has(name)) this.collections.set(name, new Map());
    return this.collections.get(name);
  }

  insertSync(collection, doc) {
    const id = String(doc._id);
    const stored = { ...doc, _id: id };
    this._col(collection).set(id, stored);
    return stored;
  }

  async findById(collection, id) {
    this.queryCount++;
    if (this.ioDelayUs > 0) await waitUs(this.ioDelayUs);
    const doc = this._col(collection).get(String(id));
    return doc ? { ...doc } : null;
  }

  async find(collection, filter = {}) {
    this.queryCount++;
    if (this.ioDelayUs > 0) await waitUs(this.ioDelayUs);
    const col = this._col(collection);
    if (filter && typeof filter._id === 'string') {
      const doc = col.get(filter._id);
      return doc && matchesFilter(doc, filter) ? [{ ...doc }] : [];
    }
    const results = [];
    for (const doc of col.values()) {
      if (matchesFilter(doc, filter)) results.push({ ...doc });
    }
    return results;
  }

  async queryProjected(collection, filter = {}, field) {
    this.queryCount++;
    if (this.ioDelayUs > 0) await waitUs(this.ioDelayUs);
    const col = this._col(collection);
    if (filter && typeof filter._id === 'string') {
      const doc = col.get(filter._id);
      return doc && matchesFilter(doc, filter) ? [{ [field]: doc[field] }] : [];
    }
    const results = [];
    for (const doc of col.values()) {
      if (matchesFilter(doc, filter)) {
        results.push({ [field]: doc[field] });
      }
    }
    return results;
  }

  async insert(collection, doc) {
    this.queryCount++;
    if (this.ioDelayUs > 0) await waitUs(this.ioDelayUs);
    return this.insertSync(collection, doc);
  }

  async updateById(collection, id, patch) {
    this.queryCount++;
    if (this.ioDelayUs > 0) await waitUs(this.ioDelayUs);
    const col = this._col(collection);
    const existing = col.get(String(id));
    if (!existing) return null;
    const updated = { ...existing, ...patch, _id: existing._id };
    col.set(existing._id, updated);
    return { ...updated };
  }

  async deleteById(collection, id) {
    this.queryCount++;
    if (this.ioDelayUs > 0) await waitUs(this.ioDelayUs);
    return this._col(collection).delete(String(id));
  }

  resetQueryCount() {
    this.queryCount = 0;
  }

  clone({ ioDelayUs } = {}) {
    const copy = new AsyncDocumentStore({ ioDelayUs: ioDelayUs ?? this.ioDelayUs });
    for (const [name, map] of this.collections.entries()) {
      for (const doc of map.values()) copy.insertSync(name, structuredClone(doc));
    }
    return copy;
  }
}

function matchesFilter(doc, filter) {
  for (const [k, v] of Object.entries(filter || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && '$in' in v) {
      if (!v.$in.map(String).includes(String(doc[k]))) return false;
    } else if (String(doc[k]) !== String(v)) {
      return false;
    }
  }
  return true;
}

/**
 * Compile the annotated Mongoose models (Blog + Reaction + SharedDraft + Annotation)
 * and build the DOG graph and descriptors map.
 */
function buildEvaluationDOG() {
  const mongoose = new Mongoose();
  const { Schema } = mongoose;
  const { ObjectId } = Schema.Types;

  const UserSchema = new Schema({
    username: String,
    email: String,
    rulekeeperEntity: String
  });

  const ArticleSchema = new Schema({
    slug: String,
    title: String,
    body: String,
    secretNote: String,
    author: annotateOwnership(
      { type: ObjectId, ref: 'User', required: true },
      { type: OwnershipType.OWNED_BY, dataSubject: 'User', onDelete: OnDeleteBehavior.CASCADE }
    )
  });

  const CommentSchema = new Schema({
    body: String,
    author: { type: ObjectId, ref: 'User' },
    article: annotateOwnership(
      { type: ObjectId, ref: 'Article', required: true },
      { type: OwnershipType.OWNED_BY, dataSubject: 'Article', onDelete: OnDeleteBehavior.CASCADE }
    )
  });

  const ReactionSchema = new Schema({
    emoji: String,
    comment: annotateOwnership(
      { type: ObjectId, ref: 'Comment', required: true },
      { type: OwnershipType.OWNED_BY, dataSubject: 'Comment', onDelete: OnDeleteBehavior.CASCADE }
    )
  });

  const SharedDraftSchema = new Schema({
    title: String,
    body: String,
    authors: annotateOwnership(
      { type: [ObjectId], ref: 'User' },
      { type: OwnershipType.SHARED_AMONG, dataSubject: 'User', onDelete: OnDeleteBehavior.ANONYMIZE }
    )
  });

  const AnnotationSchema = new Schema({
    body: String,
    author: annotateOwnership(
      { type: ObjectId, ref: 'User', required: true },
      { type: OwnershipType.OWNED_BY, dataSubject: 'User', onDelete: OnDeleteBehavior.CASCADE }
    ),
    readers: annotateOwnership(
      { type: [ObjectId], ref: 'User' },
      { type: OwnershipType.ACCESSED_BY, dataSubject: 'User', onDelete: OnDeleteBehavior.RETAIN }
    )
  });

  mongoose.model('User', UserSchema);
  mongoose.model('Article', ArticleSchema);
  mongoose.model('Comment', CommentSchema);
  mongoose.model('Reaction', ReactionSchema);
  mongoose.model('SharedDraft', SharedDraftSchema);
  mongoose.model('Annotation', AnnotationSchema);

  const graph = new DOGBuilder(mongoose).build();
  const subjectModels = new Set(['User']);
  const descriptorsByModel = new Map();
  for (const modelName of ['Article', 'Comment', 'Reaction', 'SharedDraft', 'Annotation']) {
    const inferred = inferOwners(graph, modelName);
    descriptorsByModel.set(modelName, descriptorsFromLocalDOG(modelName, inferred, subjectModels));
  }

  return { mongoose, graph, descriptorsByModel };
}

function createEvaluationPolicyData() {
  const endpoints = [
    { endpoint: 'GET /articles/:id', operation: 'readArticle' },
    { endpoint: 'PUT /articles/:id', operation: 'updateArticle' },
    { endpoint: 'DELETE /articles/:id', operation: 'deleteArticle' },
    { endpoint: 'GET /comments/:id', operation: 'readComment' },
    { endpoint: 'POST /comments', operation: 'createComment' },
    { endpoint: 'PUT /comments/:id', operation: 'updateComment' },
    { endpoint: 'DELETE /comments/:id', operation: 'deleteComment' },
    { endpoint: 'GET /reactions/:id', operation: 'readReaction' },
    { endpoint: 'GET /shared/:id', operation: 'readSharedDraft' },
    { endpoint: 'GET /annotations/:id', operation: 'readAnnotation' },
    { endpoint: 'GET /articles/analytics', operation: 'analyticsArticle' },
    { endpoint: 'GET /articles/admin-audit', operation: 'auditArticle' }
  ];

  return {
    principals: {
      alice: { entity: 'entity-alice', role: 'member' },
      bob: { entity: 'entity-bob', role: 'member' },
      carol: { entity: 'entity-carol', role: 'member' },
      clerk: { entity: 'entity-clerk', role: 'controller' },
      guest: { entity: 'entity-guest', role: 'guest' }
    },
    entities: {
      'entity-alice': { roles: ['Data Subject'] },
      'entity-bob': { roles: ['Data Subject'] },
      'entity-carol': { roles: ['Data Subject'] },
      'entity-clerk': { roles: ['Data Controller'] },
      'entity-guest': { roles: ['Data Controller'] }
    },
    consents: {
      'entity-alice': { purposes: ['blog_core'] },
      'entity-bob': { purposes: [] },
      'entity-carol': { purposes: ['blog_core'] }
    },
    operation_endpoints: endpoints,
    operation_purposes: endpoints.map(({ operation }) => ({
      operation,
      purpose: operation === 'analyticsArticle' ? 'analytics'
        : operation === 'auditArticle' ? 'legal_audit'
        : 'blog_core'
    })),
    maximum_data: [
      { purpose: 'blog_core', data: ['articleBody', 'commentBody', 'reactionEmoji', 'sharedBody', 'annotationBody'] },
      { purpose: 'analytics', data: ['articleBody'] },
      { purpose: 'legal_audit', data: ['articleBody'] }
    ],
    data_purposes: [
      { data: 'articleBody', purposes: ['blog_core', 'analytics', 'legal_audit'] },
      { data: 'articleSecret', purposes: ['legal_audit'] },
      { data: 'commentBody', purposes: ['blog_core'] },
      { data: 'reactionEmoji', purposes: ['blog_core'] },
      { data: 'sharedBody', purposes: ['blog_core'] },
      { data: 'annotationBody', purposes: ['blog_core'] }
    ],
    lawfulness_bases: [
      { purpose: 'blog_core', base: 'consent' },
      { purpose: 'analytics', base: 'consent' },
      { purpose: 'legal_audit', base: 'legal_obligation' }
    ],
    role_operations: [
      {
        role: 'member',
        operations: [
          'readArticle', 'updateArticle', 'deleteArticle',
          'readComment', 'createComment', 'updateComment', 'deleteComment',
          'readReaction', 'readSharedDraft', 'readAnnotation', 'analyticsArticle'
        ]
      },
      {
        role: 'controller',
        operations: endpoints.map(e => e.operation)
      }
    ],
    personal_data_items: [
      'articleBody', 'articleSecret', 'commentBody', 'reactionEmoji', 'sharedBody', 'annotationBody'
    ],
    personal_data_tables: [
      { table: 'articles', column: 'author' },
      { table: 'comments', column: 'article' },
      { table: 'reactions', column: 'comment' },
      { table: 'shareddrafts', column: 'authors' },
      { table: 'annotations', column: 'author' }
    ],
    data_location: {
      articles: { body: { data: 'articleBody' }, secretNote: { data: 'articleSecret' } },
      comments: { body: { data: 'commentBody' } },
      reactions: { emoji: { data: 'reactionEmoji' } },
      shareddrafts: { body: { data: 'sharedBody' } },
      annotations: { body: { data: 'annotationBody' } }
    }
  };
}

function seedEvaluationStore({ ioDelayUs = 0 } = {}) {
  const store = new AsyncDocumentStore({ ioDelayUs });

  // Users (Data Subjects)
  store.insertSync('User', { _id: 'u-alice', username: 'alice', rulekeeperEntity: 'entity-alice' });
  store.insertSync('User', { _id: 'u-bob', username: 'bob', rulekeeperEntity: 'entity-bob' });
  store.insertSync('User', { _id: 'u-carol', username: 'carol', rulekeeperEntity: 'entity-carol' });

  // Articles (1-hop -> User)
  store.insertSync('Article', { _id: 'art-alice-1', slug: 'alice-1', title: 'Alice 1', body: 'hello', author: 'u-alice' });
  store.insertSync('Article', { _id: 'art-bob-1', slug: 'bob-1', title: 'Bob 1', body: 'bob post', author: 'u-bob' });
  store.insertSync('Article', { _id: 'art-carol-1', slug: 'carol-1', title: 'Carol 1', body: 'carol post', author: 'u-carol' });
  store.insertSync('Article', { _id: 'art-alice-secret', slug: 'alice-sec', title: 'Secret', body: 'hello', secretNote: 'top-secret', author: 'u-alice' });
  store.insertSync('Article', { _id: 'art-dangling', slug: 'dangling', title: 'Orphan', body: 'orphan', author: 'u-missing' });

  // Comments (2-hop -> Article -> User)
  // Notice cmt-bob-on-alice is authored by Bob, on Alice's article:
  // DOG & intended blog policy say Alice (article owner) owns it, NOT Bob!
  store.insertSync('Comment', { _id: 'cmt-alice-1', body: 'nice', author: 'u-alice', article: 'art-alice-1' });
  store.insertSync('Comment', { _id: 'cmt-bob-on-alice', body: 'bob reply', author: 'u-bob', article: 'art-alice-1' });
  store.insertSync('Comment', { _id: 'cmt-bob-1', body: 'bob cmt', author: 'u-bob', article: 'art-bob-1' });
  store.insertSync('Comment', { _id: 'cmt-carol-1', body: 'carol cmt', author: 'u-carol', article: 'art-carol-1' });
  store.insertSync('Comment', { _id: 'cmt-dangling', body: 'broken', author: 'u-alice', article: 'art-missing' });
  store.insertSync('Comment', { _id: 'cmt-null-ref', body: 'legacy', author: 'u-alice', article: null });

  // Reactions (3-hop -> Comment -> Article -> User)
  store.insertSync('Reaction', { _id: 'rxn-alice-1', emoji: '+1', comment: 'cmt-bob-on-alice' });
  store.insertSync('Reaction', { _id: 'rxn-bob-1', emoji: 'heart', comment: 'cmt-bob-1' });
  store.insertSync('Reaction', { _id: 'rxn-dangling', emoji: '?', comment: 'cmt-dangling' });

  // SharedDraft (SHARED_AMONG multiple Users)
  store.insertSync('SharedDraft', { _id: 'draft-ac', title: 'Joint AC', body: 'shared ac', authors: ['u-alice', 'u-carol'] });
  store.insertSync('SharedDraft', { _id: 'draft-ab', title: 'Joint AB', body: 'shared ab', authors: ['u-alice', 'u-bob'] });
  store.insertSync('SharedDraft', { _id: 'draft-empty', title: 'Empty', body: 'none', authors: [] });

  // Annotation (OWNED_BY author + ACCESSED_BY readers)
  store.insertSync('Annotation', { _id: 'ann-alice-bob-reads', body: 'note', author: 'u-alice', readers: ['u-bob'] });
  store.insertSync('Annotation', { _id: 'ann-alice-broken-reader', body: 'note', author: 'u-alice', readers: ['u-missing'] });

  return store;
}

function createConfiguredPolicyManager() {
  return new LocalPolicyManager(createEvaluationPolicyData());
}

module.exports = {
  AsyncDocumentStore,
  buildEvaluationDOG,
  createEvaluationPolicyData,
  createConfiguredPolicyManager,
  seedEvaluationStore
};
