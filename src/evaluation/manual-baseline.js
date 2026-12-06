'use strict';

/**
 * manual-baseline.js
 * Ground-truth Manual RuleKeeper baseline and hooks simulator.
 *
 * Represents two manual baselines against which DOG+RuleKeeper is compared:
 *   1. Intended Manual Ground-Truth Policy: hand-written ownership + GDPR
 *      authorization specification covering direct, transitive (2-hop, 3-hop),
 *      shared ownership, accessorship, consent, purpose limitation, and data
 *      minimization.
 *   2. Naive Manual RuleKeeper (personal_data_tables 1-hop column check):
 *      mirrors rulekeeper/RuleKeeper Middleware/hooks/data_ownership.js where
 *      each table declares only a single direct column in `personal_data_tables`.
 */

const crypto = require('node:crypto');
const { createRecordPolicy } = require('../integration/RuleKeeperRecordPolicy');

function collectFlatKeys(value, prefix = '', out = new Set()) {
  if (Array.isArray(value) && value.length) {
    for (const item of value) collectFlatKeys(item, prefix, out);
  } else if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length) {
    for (const [k, v] of Object.entries(value)) {
      collectFlatKeys(v, prefix ? `${prefix}.${k}` : k, out);
    }
  } else if (prefix) {
    out.add(prefix);
  }
  return [...out];
}

/**
 * Create a Manual RuleKeeper 1-hop hook evaluator (mirrors RuleKeeper Middleware's
 * access_control -> data_ownership -> data_transfer hooks with an in-memory TTL cache).
 */
function createManualRuleKeeperMiddleware({ policyManager, store, cacheTtlMs = 20000 }) {
  const cache = new Map();

  function cacheGet(key) {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      cache.delete(key);
      return undefined;
    }
    return entry.value;
  }

  function cacheSet(key, value) {
    cache.set(key, { value, expiresAt: Date.now() + cacheTtlMs });
  }

  async function evaluateQuery({ principal, operation, collection, table, records, filter = {} }) {
    if (!policyManager.evaluateAccessControl(principal, operation)) {
      return { allowed: false, reason: 'access_control_denied' };
    }

    const ctx = policyManager.getPrincipalContext(principal);
    if (!ctx.roles || ctx.roles.length === 0) {
      return { allowed: false, reason: 'missing_gdpr_role' };
    }

    const personalData = policyManager.checkPersonalData({ mongooseCollection: { name: table } });
    if (!personalData) {
      return { allowed: true, reason: 'non_personal_table' };
    }

    const isSubject = ctx.roles.includes('Data Subject');
    const isController = ['Data Controller', 'Data Processor', 'Third Party']
      .some(r => ctx.roles.includes(r));
    if (!isSubject && !isController) {
      return { allowed: false, reason: 'unauthorized_gdpr_role' };
    }

    // Mirrors data_ownership.js: check cache by SHA1(JSON(filter)), else query column
    const cacheKey = crypto.createHash('sha1')
      .update(`${table}:${JSON.stringify(filter)}`)
      .digest('base64');

    let subjectIds = cacheGet(cacheKey);
    if (subjectIds === undefined) {
      const rows = await store.queryProjected(collection, filter, personalData.column);
      subjectIds = [];
      for (const row of rows) {
        const val = row?.[personalData.column];
        if (val != null) {
          if (Array.isArray(val)) subjectIds.push(...val.map(String));
          else subjectIds.push(String(val));
        }
      }
      cacheSet(cacheKey, subjectIds);
    }

    // Map user IDs to RuleKeeper entities
    const entities = [];
    for (const id of subjectIds) {
      const user = await store.findById('User', id);
      if (user) entities.push(user.rulekeeperEntity ?? String(user._id));
      else entities.push(String(id));
    }

    const uniqueEntities = [...new Set(entities)];
    const isOwner = uniqueEntities.length === 1 && uniqueEntities[0] === ctx.entity;
    if (isSubject && !isOwner) {
      return { allowed: false, reason: 'data_subject_not_owner' };
    }
    if (uniqueEntities.length === 0) {
      return { allowed: false, reason: 'unresolved_subjects' };
    }

    const dataFields = Array.isArray(records) && records.length > 0
      ? collectFlatKeys(records[0])
      : records ? collectFlatKeys(records) : [];

    const subjects = { key: 'principal', list: uniqueEntities };
    const transferOk = policyManager.evaluateDataTransferControl(
      principal, operation, dataFields, table, subjects
    );

    return {
      allowed: transferOk === true,
      reason: transferOk === true ? 'allowed' : 'data_transfer_denied'
    };
  }

  return { evaluateQuery, clearCache: () => cache.clear() };
}

/**
 * Hand-written Ground Truth Manual Policy Evaluator.
 * Explicitly encodes the intended GDPR ownership semantics across all models:
 *   - Article      -> author (User) [OWNED_BY]
 *   - Comment      -> article -> author (User) [OWNED_BY]
 *   - Reaction     -> comment -> article -> author (User) [OWNED_BY]
 *   - SharedDraft  -> authors[] (User) [SHARED_AMONG]
 *   - Annotation   -> author (User) [OWNED_BY] + readers[] (User) [ACCESSED_BY]
 */
function createGroundTruthManualEvaluator({ policyManager, store }) {
  const tableMap = {
    Article: 'articles',
    Comment: 'comments',
    Reaction: 'reactions',
    SharedDraft: 'shareddrafts',
    Annotation: 'annotations'
  };

  async function resolveIntendedOwners(collection, doc) {
    if (!doc) return null;

    if (collection === 'Article') {
      if (!doc.author) return null;
      const user = await store.findById('User', doc.author);
      return user ? [user.rulekeeperEntity ?? String(user._id)] : null;
    }

    if (collection === 'Comment') {
      if (!doc.article) return null;
      const article = await store.findById('Article', doc.article);
      if (!article?.author) return null;
      const user = await store.findById('User', article.author);
      return user ? [user.rulekeeperEntity ?? String(user._id)] : null;
    }

    if (collection === 'Reaction') {
      if (!doc.comment) return null;
      const comment = await store.findById('Comment', doc.comment);
      if (!comment?.article) return null;
      const article = await store.findById('Article', comment.article);
      if (!article?.author) return null;
      const user = await store.findById('User', article.author);
      return user ? [user.rulekeeperEntity ?? String(user._id)] : null;
    }

    if (collection === 'SharedDraft') {
      if (!Array.isArray(doc.authors) || doc.authors.length === 0) return null;
      const entities = [];
      for (const uid of doc.authors) {
        if (!uid) return null;
        const user = await store.findById('User', uid);
        if (!user) return null;
        entities.push(user.rulekeeperEntity ?? String(user._id));
      }
      return [...new Set(entities)];
    }

    if (collection === 'Annotation') {
      // Must have at least one OWNED_BY owner; ACCESSED_BY readers do not grant write/transfer ownership
      if (!doc.author) return null;
      const owner = await store.findById('User', doc.author);
      if (!owner) return null;
      // Validate readers references if present so dangling references fail closed
      if (Array.isArray(doc.readers)) {
        for (const r of doc.readers) {
          if (r == null) return null;
          const reader = await store.findById('User', r);
          if (!reader) return null;
        }
      }
      return [owner.rulekeeperEntity ?? String(owner._id)];
    }

    return null;
  }

  return async function manualEval(principal, collection, operation, tc = {}) {
    if (!policyManager.evaluateAccessControl(principal, operation)) return false;

    const ctx = policyManager.getPrincipalContext(principal);
    const roles = ctx?.roles || [];
    const isDataSubject = roles.includes('Data Subject');
    const isController = ['Data Controller', 'Data Processor', 'Third Party'].some(r => roles.includes(r));
    const table = tableMap[collection];
    if (!table || (!isDataSubject && !isController)) return false;
    if (policyManager.checkPersonalData({ mongooseCollection: { name: table } })?.table !== table) {
      return false;
    }

    const docs = Array.isArray(tc.documents)
      ? tc.documents
      : tc.document
        ? [tc.document]
        : tc.recordId
          ? [await store.findById(collection, tc.recordId)]
          : [];

    if (docs.length === 0) return false;

    for (const doc of docs) {
      const owners = await resolveIntendedOwners(collection, doc);
      if (!owners || owners.length === 0) return false;
      if (isDataSubject && !owners.includes(ctx.entity)) return false;

      const dataFields = collectFlatKeys(doc);
      const ok = policyManager.evaluateDataTransferControl(
        principal, operation, dataFields, table, { key: 'principal', list: owners }
      );
      if (ok !== true) return false;

      // For ownership transfer / proposed document check (if tc.proposedDocument is provided)
      if (tc.proposedDocument) {
        const proposedOwners = await resolveIntendedOwners(collection, tc.proposedDocument);
        if (!proposedOwners || proposedOwners.length === 0) return false;
        if (isDataSubject && !proposedOwners.includes(ctx.entity)) return false;
        const proposedOk = policyManager.evaluateDataTransferControl(
          principal, operation, collectFlatKeys(tc.proposedDocument), table, { key: 'principal', list: proposedOwners }
        );
        if (proposedOk !== true) return false;
      }
    }

    return true;
  };
}

/**
 * Create a DOG + RuleKeeper evaluator backed by the real DOGBuilder, inferOwners,
 * descriptorsFromLocalDOG, OwnerResolver, and RuleKeeperRecordPolicy.
 */
function createDOGEvaluator({ policyManager, store, descriptorsByModel }) {
  const { authorizeOperation, authorizeRecord } = createRecordPolicy(policyManager);
  const tableMap = {
    Article: 'articles',
    Comment: 'comments',
    Reaction: 'reactions',
    SharedDraft: 'shareddrafts',
    Annotation: 'annotations'
  };

  const findById = (modelName, id) => store.findById(modelName, id);
  const toEntityId = async ({ model, id }) => {
    const user = await store.findById(model, id);
    return user && (user.rulekeeperEntity ?? String(user._id));
  };

  return async function dogEval(principal, collection, operation, tc = {}) {
    const table = tableMap[collection];
    const mockModel = { collection: { name: table } };
    const authorization = authorizeOperation({ principal, operation }, mockModel, { mongooseCollection: { name: table } });
    if (!authorization) return false;

    const descriptors = descriptorsByModel.get(collection) || [];
    const docs = Array.isArray(tc.documents)
      ? tc.documents
      : tc.document
        ? [tc.document]
        : tc.recordId
          ? [await store.findById(collection, tc.recordId)]
          : [];

    if (docs.length === 0) return false;

    for (const doc of docs) {
      if (!doc) return false;
      const allowed = await authorizeRecord({
        authorization,
        model: collection,
        document: doc,
        descriptors,
        findById,
        toEntityId
      });
      if (!allowed) return false;

      if (tc.proposedDocument) {
        const proposedAllowed = await authorizeRecord({
          authorization,
          model: collection,
          document: tc.proposedDocument,
          descriptors,
          findById,
          toEntityId
        });
        if (!proposedAllowed) return false;
      }
    }

    return true;
  };
}

module.exports = {
  collectFlatKeys,
  createManualRuleKeeperMiddleware,
  createGroundTruthManualEvaluator,
  createDOGEvaluator
};
