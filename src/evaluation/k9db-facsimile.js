'use strict';

/**
 * k9db-facsimile.js
 * Lightweight Node.js facsimile of K9db (brownsys/K9db, k9db/k9db/shards/).
 *
 * Models K9db's core architectural mechanisms for latency & semantics comparison
 * against DOG+RuleKeeper, Manual RuleKeeper, and Baseline MERN:
 *   1. Schema-level DOG registration (OWNED_BY, SHARED_AMONG, ACCESSED_BY, onDelete)
 *   2. Physical per-data-subject shard partitioning (`shards[shardKey][collection]`)
 *   3. In-memory primary-key -> shard directory (`pkDirectory`)
 *   4. In-memory incremental transitive ownership index (`ownershipIndex`)
 *   5. Write-time FK integrity enforcement and eager shard placement (O(1) per hop)
 *   6. Read-time O(1) shard-scoped lookup (zero multi-hop traversal on read!)
 *   7. Built-in GDPR SAR `gdprGet` and `gdprForget` (CASCADE / ANONYMIZE / RETAIN)
 */

function waitUs(us) {
  if (!us || us <= 0) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, us / 1000));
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

class K9dbFacsimile {
  /**
   * @param {Object} [options]
   * @param {string} [options.subjectModel='User']
   * @param {number} [options.ioDelayUs=0] - Simulated single-shard storage I/O delay (microseconds)
   */
  constructor({ subjectModel = 'User', ioDelayUs = 0 } = {}) {
    this.subjectModel = subjectModel;
    this.ioDelayUs = ioDelayUs;

    /** @type {Map<string, Array<{ field: string, target: string, type: string, onDelete: string }>>} */
    this.schemaEdges = new Map();
    /** @type {Map<string, Array<{ collection: string, field: string, type: string, onDelete: string }>>} */
    this.reverseEdges = new Map();

    // Per-subject shards: shardKey ("User:<id>") -> Map<collection, Map<docId, doc>>
    this.shards = new Map();
    // In-memory PK -> Set<shardKey> directory (k9db/shards/sqlengine/select.cc Case 3)
    this.pkDirectory = new Map();
    // In-memory transitive ownership index: collection -> Map<docId, Set<subjectId>>
    this.ownershipIndex = new Map();
    // Default unowned collection storage (e.g. if a collection has no OWNED_BY edges)
    this.defaultShard = new Map();

    this.storageOps = 0;
  }

  /**
   * Register a collection and its K9db ownership annotations.
   * @param {string} collection
   * @param {Array<{ field: string, target: string, type: string, onDelete?: string }>} edges
   */
  registerCollection(collection, edges = []) {
    this.schemaEdges.set(collection, edges.map(e => ({
      field: e.field,
      target: e.target,
      type: e.type,
      onDelete: e.onDelete || 'CASCADE'
    })));
    if (!this.pkDirectory.has(collection)) this.pkDirectory.set(collection, new Map());
    if (!this.ownershipIndex.has(collection)) this.ownershipIndex.set(collection, new Map());
    if (!this.defaultShard.has(collection)) this.defaultShard.set(collection, new Map());

    for (const edge of edges) {
      if (!this.reverseEdges.has(edge.target)) this.reverseEdges.set(edge.target, []);
      this.reverseEdges.get(edge.target).push({
        collection,
        field: edge.field,
        type: edge.type,
        onDelete: edge.onDelete || 'CASCADE'
      });
    }
  }

  /**
   * Build schema registrations directly from an existing DOG Graph instance.
   * @param {import('../dog/Graph').Graph} graph
   */
  registerFromDOG(graph) {
    for (const collection of graph.getCollections()) {
      const edges = graph.getEdgesFrom(collection).map(e => ({
        field: e.field,
        target: e.to,
        type: e.type,
        onDelete: e.onDelete || 'CASCADE'
      }));
      this.registerCollection(collection, edges);
    }
  }

  _shardKey(subjectId) {
    return `${this.subjectModel}:${String(subjectId)}`;
  }

  _ensureShard(subjectId) {
    const key = this._shardKey(subjectId);
    if (!this.shards.has(key)) this.shards.set(key, new Map());
    return { key, map: this.shards.get(key) };
  }

  _ensureShardCollection(subjectId, collection) {
    const { key, map } = this._ensureShard(subjectId);
    if (!map.has(collection)) map.set(collection, new Map());
    return { key, colMap: map.get(collection) };
  }

  /**
   * Resolve owning subject IDs in O(1) per edge using the in-memory transitive
   * ownership index, while enforcing FK existence (mirrors K9db DirectInsert / TransitiveInsert).
   */
  _resolveInsertOwnersSync(collection, doc) {
    if (collection === this.subjectModel) {
      return new Set([String(doc._id)]);
    }

    const edges = this.schemaEdges.get(collection) || [];
    const ownershipEdges = edges.filter(e => e.type === 'OWNED_BY' || e.type === 'SHARED_AMONG');
    if (ownershipEdges.length === 0) return new Set();

    const owners = new Set();
    for (const edge of ownershipEdges) {
      const raw = doc[edge.field];
      const refs = Array.isArray(raw) ? raw : [raw];
      for (const ref of refs) {
        if (ref == null) {
          throw Object.assign(new Error(`K9db integrity error: null FK ${collection}.${edge.field}`), {
            code: 'K9DB_INTEGRITY_ERROR', status: 400
          });
        }
        const refId = String(ref);
        if (edge.target === this.subjectModel) {
          if (!this.pkDirectory.get(this.subjectModel)?.has(refId)) {
            throw Object.assign(new Error(`K9db integrity error: missing ${this.subjectModel} ${refId}`), {
              code: 'K9DB_INTEGRITY_ERROR', status: 400
            });
          }
          owners.add(refId);
        } else {
          // O(1) transitive index lookup — no multi-hop DB traversal!
          const parentOwners = this.ownershipIndex.get(edge.target)?.get(refId);
          if (!parentOwners || parentOwners.size === 0) {
            throw Object.assign(new Error(`K9db integrity error: missing parent ${edge.target} ${refId}`), {
              code: 'K9DB_INTEGRITY_ERROR', status: 400
            });
          }
          for (const o of parentOwners) owners.add(o);
        }
      }
    }

    // Also validate ACCESSED_BY FK existence if present (without adding to ownership shards)
    for (const edge of edges.filter(e => e.type === 'ACCESSED_BY')) {
      const raw = doc[edge.field];
      const refs = Array.isArray(raw) ? raw : (raw == null ? [] : [raw]);
      for (const ref of refs) {
        const refId = String(ref);
        if (!this.pkDirectory.get(edge.target)?.has(refId)) {
          throw Object.assign(new Error(`K9db integrity error: missing accessor ${edge.target} ${refId}`), {
            code: 'K9DB_INTEGRITY_ERROR', status: 400
          });
        }
      }
    }

    if (owners.size === 0) {
      throw Object.assign(new Error(`K9db integrity error: ${collection} has zero resolved owners`), {
        code: 'K9DB_INTEGRITY_ERROR', status: 400
      });
    }
    return owners;
  }

  insertSync(collection, doc) {
    const id = String(doc._id);
    const stored = { ...doc, _id: id };
    const owners = this._resolveInsertOwnersSync(collection, stored);

    if (collection === this.subjectModel) {
      this._ensureShard(id);
    }

    const shardKeys = new Set();
    if (owners.size > 0) {
      for (const ownerId of owners) {
        const { key, colMap } = this._ensureShardCollection(ownerId, collection);
        colMap.set(id, stored);
        shardKeys.add(key);
      }
      this.ownershipIndex.get(collection).set(id, owners);
    } else {
      this.defaultShard.get(collection).set(id, stored);
      shardKeys.add('__default__');
    }

    this.pkDirectory.get(collection).set(id, shardKeys);
    return { doc: { ...stored }, owners: [...owners] };
  }

  async insert(collection, doc) {
    this.storageOps++;
    if (this.ioDelayUs > 0) await waitUs(this.ioDelayUs);
    return this.insertSync(collection, doc);
  }

  /**
   * O(1) point read using shard-scoped lookup.
   * When subjectId is provided (data subject query), checks directly in that user's shard.
   * When subjectId is null (controller/system lookup), uses pkDirectory in O(1).
   */
  async getById(collection, id, subjectId = null) {
    this.storageOps++;
    if (this.ioDelayUs > 0) await waitUs(this.ioDelayUs);

    const docId = String(id);
    if (subjectId != null) {
      const shard = this.shards.get(this._shardKey(subjectId));
      const doc = shard?.get(collection)?.get(docId);
      const owners = this.ownershipIndex.get(collection)?.get(docId);
      return doc
        ? { doc: { ...doc }, owners: owners ? [...owners] : [] }
        : null;
    }

    const shardKeys = this.pkDirectory.get(collection)?.get(docId);
    if (!shardKeys || shardKeys.size === 0) return null;
    const firstKey = shardKeys.values().next().value;
    const doc = firstKey === '__default__'
      ? this.defaultShard.get(collection)?.get(docId)
      : this.shards.get(firstKey)?.get(collection)?.get(docId);
    if (!doc) return null;
    const owners = this.ownershipIndex.get(collection)?.get(docId);
    return { doc: { ...doc }, owners: owners ? [...owners] : [] };
  }

  /**
   * O(|user's rows|) shard-scoped scan — reads ONLY from the requesting subject's shard.
   */
  async scanBySubject(collection, subjectId, filter = {}) {
    this.storageOps++;
    if (this.ioDelayUs > 0) await waitUs(this.ioDelayUs);

    const shard = this.shards.get(this._shardKey(subjectId));
    const colMap = shard?.get(collection);
    if (!colMap) return [];
    const results = [];
    for (const doc of colMap.values()) {
      if (matchesFilter(doc, filter)) results.push({ ...doc });
    }
    return results;
  }

  async updateById(collection, id, patch, subjectId = null) {
    this.storageOps++;
    if (this.ioDelayUs > 0) await waitUs(this.ioDelayUs);

    const docId = String(id);
    const oldOwners = this.ownershipIndex.get(collection)?.get(docId);
    if (!oldOwners || oldOwners.size === 0) return null;
    if (subjectId != null && !oldOwners.has(String(subjectId))) {
      return null;
    }

    const firstOwner = oldOwners.values().next().value;
    const existing = this.shards.get(this._shardKey(firstOwner))?.get(collection)?.get(docId);
    if (!existing) return null;

    const updated = { ...existing, ...patch, _id: docId };
    const newOwners = this._resolveInsertOwnersSync(collection, updated);

    // Move shards if ownership changed
    const newShardKeys = new Set();
    for (const oldOwner of oldOwners) {
      if (!newOwners.has(oldOwner)) {
        this.shards.get(this._shardKey(oldOwner))?.get(collection)?.delete(docId);
      }
    }
    for (const newOwner of newOwners) {
      const { key, colMap } = this._ensureShardCollection(newOwner, collection);
      colMap.set(docId, updated);
      newShardKeys.add(key);
    }

    this.ownershipIndex.get(collection).set(docId, newOwners);
    this.pkDirectory.get(collection).set(docId, newShardKeys);

    // Propagate ownership change downstream if owner set changed
    if (!setsEqual(oldOwners, newOwners)) {
      this._propagateOwnershipChange(collection, docId);
    }

    return { doc: { ...updated }, owners: [...newOwners] };
  }

  _propagateOwnershipChange(parentCollection, parentId) {
    const dependents = this.reverseEdges.get(parentCollection) || [];
    for (const dep of dependents) {
      if (dep.type !== 'OWNED_BY' && dep.type !== 'SHARED_AMONG') continue;
      const depPkMap = this.pkDirectory.get(dep.collection);
      if (!depPkMap) continue;
      for (const [childId, childShardKeys] of depPkMap.entries()) {
        const firstKey = childShardKeys.values().next().value;
        const childDoc = this.shards.get(firstKey)?.get(dep.collection)?.get(childId);
        if (!childDoc) continue;
        const refVal = childDoc[dep.field];
        const refs = Array.isArray(refVal) ? refVal.map(String) : [String(refVal)];
        if (!refs.includes(String(parentId))) continue;

        const oldChildOwners = this.ownershipIndex.get(dep.collection).get(childId) || new Set();
        const newChildOwners = this._resolveInsertOwnersSync(dep.collection, childDoc);
        const newKeys = new Set();
        for (const o of oldChildOwners) {
          if (!newChildOwners.has(o)) {
            this.shards.get(this._shardKey(o))?.get(dep.collection)?.delete(childId);
          }
        }
        for (const o of newChildOwners) {
          const { key, colMap } = this._ensureShardCollection(o, dep.collection);
          colMap.set(childId, childDoc);
          newKeys.add(key);
        }
        this.ownershipIndex.get(dep.collection).set(childId, newChildOwners);
        depPkMap.set(childId, newKeys);
        this._propagateOwnershipChange(dep.collection, childId);
      }
    }
  }

  async deleteById(collection, id, subjectId = null) {
    this.storageOps++;
    if (this.ioDelayUs > 0) await waitUs(this.ioDelayUs);

    const docId = String(id);
    const owners = this.ownershipIndex.get(collection)?.get(docId);
    if (!owners) return false;
    if (subjectId != null && !owners.has(String(subjectId))) return false;

    for (const ownerId of owners) {
      this.shards.get(this._shardKey(ownerId))?.get(collection)?.delete(docId);
    }
    this.ownershipIndex.get(collection).delete(docId);
    this.pkDirectory.get(collection).delete(docId);
    return true;
  }

  /**
   * K9db GDPR GET (Subject Access Request): O(1) shard dump.
   */
  async gdprGet(subjectId) {
    this.storageOps++;
    if (this.ioDelayUs > 0) await waitUs(this.ioDelayUs);

    const shard = this.shards.get(this._shardKey(subjectId));
    const dump = {};
    if (!shard) return dump;
    for (const [collection, colMap] of shard.entries()) {
      dump[collection] = Array.from(colMap.values(), doc => ({ ...doc }));
    }
    return dump;
  }

  /**
   * K9db GDPR FORGET (Right to be Forgotten): shard-local cascade delete / anonymize.
   */
  async gdprForget(subjectId) {
    this.storageOps++;
    if (this.ioDelayUs > 0) await waitUs(this.ioDelayUs);

    const sid = String(subjectId);
    const shardKey = this._shardKey(sid);
    const shard = this.shards.get(shardKey);
    const stats = { deleted: 0, anonymized: 0, retained: 0 };
    if (!shard) return stats;

    for (const [collection, colMap] of shard.entries()) {
      const edges = this.schemaEdges.get(collection) || [];
      const hasAnonymize = edges.some(e => e.onDelete === 'ANONYMIZE');
      const hasRetain = edges.some(e => e.onDelete === 'RETAIN');

      for (const [docId, doc] of colMap.entries()) {
        const owners = this.ownershipIndex.get(collection)?.get(docId);
        if (owners && owners.size > 1) {
          // Shared ownership: remove forgotten subject from shard; keep for remaining co-owners
          owners.delete(sid);
          this.pkDirectory.get(collection)?.get(docId)?.delete(shardKey);
          for (const edge of edges) {
            if (Array.isArray(doc[edge.field])) {
              doc[edge.field] = doc[edge.field].filter(v => String(v) !== sid);
            }
          }
          stats.anonymized++;
          continue;
        }

        if (collection !== this.subjectModel && hasRetain && !edges.some(e => e.onDelete === 'CASCADE')) {
          stats.retained++;
          continue;
        }
        if (collection !== this.subjectModel && hasAnonymize && !edges.some(e => e.onDelete === 'CASCADE')) {
          for (const edge of edges) {
            if (edge.onDelete === 'ANONYMIZE') {
              doc[edge.field] = Array.isArray(doc[edge.field]) ? [] : null;
            }
          }
          stats.anonymized++;
          continue;
        }

        this.ownershipIndex.get(collection)?.delete(docId);
        this.pkDirectory.get(collection)?.delete(docId);
        stats.deleted++;
      }
    }

    this.shards.delete(shardKey);
    return stats;
  }

  resetStorageOps() {
    this.storageOps = 0;
  }

  clone({ ioDelayUs } = {}) {
    const copy = new K9dbFacsimile({
      subjectModel: this.subjectModel,
      ioDelayUs: ioDelayUs ?? this.ioDelayUs
    });
    for (const [col, edges] of this.schemaEdges.entries()) {
      copy.registerCollection(col, edges);
    }
    // Insert subject roots first, then topological order by edge dependencies
    const remaining = new Set(this.schemaEdges.keys());
    const ordered = [];
    if (remaining.has(this.subjectModel)) {
      ordered.push(this.subjectModel);
      remaining.delete(this.subjectModel);
    }
    while (remaining.size > 0) {
      let progressed = false;
      for (const col of [...remaining]) {
        const deps = (this.schemaEdges.get(col) || [])
          .filter(e => e.target !== col)
          .map(e => e.target);
        if (deps.every(d => !remaining.has(d))) {
          ordered.push(col);
          remaining.delete(col);
          progressed = true;
        }
      }
      if (!progressed) {
        ordered.push(...remaining);
        break;
      }
    }

    for (const col of ordered) {
      const pkMap = this.pkDirectory.get(col);
      if (!pkMap) continue;
      for (const [docId, shardKeys] of pkMap.entries()) {
        const firstKey = shardKeys.values().next().value;
        const doc = firstKey === '__default__'
          ? this.defaultShard.get(col)?.get(docId)
          : this.shards.get(firstKey)?.get(col)?.get(docId);
        if (doc) copy.insertSync(col, structuredClone(doc));
      }
    }
    return copy;
  }
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

module.exports = { K9dbFacsimile };
