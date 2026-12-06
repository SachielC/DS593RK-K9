'use strict';

/**
 * policy-engine.js
 * Deterministic local PolicyManager matching RuleKeeper's Rego/WASM semantics
 * (rulekeeper/RuleKeeper Manager/policies/rego/**) and PolicyManager.js API.
 *
 * Allows correctness evaluation and latency benchmarks to run identically
 * without requiring an external OPA binary or MongoDB daemon, while matching
 * the exact evaluation contract of RuleKeeper's PolicyManager.
 */

class LocalPolicyManager {
  /**
   * @param {Object} policyData - RuleKeeper data.json structure
   */
  constructor(policyData) {
    this.data = policyData;
    this._rebuildIndexes();
  }

  _rebuildIndexes() {
    const d = this.data;
    this._operationByEndpoint = new Map();
    for (const entry of d.operation_endpoints || []) {
      this._operationByEndpoint.set(entry.endpoint, entry.operation);
    }
    this._purposeByOperation = new Map();
    for (const entry of d.operation_purposes || []) {
      this._purposeByOperation.set(entry.operation, entry.purpose);
    }
    this._maxDataByPurpose = new Map();
    for (const entry of d.maximum_data || []) {
      this._maxDataByPurpose.set(entry.purpose, new Set(entry.data || []));
    }
    this._purposesByData = new Map();
    for (const entry of d.data_purposes || []) {
      this._purposesByData.set(entry.data, new Set(entry.purposes || []));
    }
    this._lawfulnessByPurpose = new Map();
    for (const entry of d.lawfulness_bases || []) {
      this._lawfulnessByPurpose.set(entry.purpose, entry.base);
    }
    this._opsByRole = new Map();
    for (const entry of d.role_operations || []) {
      this._opsByRole.set(entry.role, new Set(entry.operations || []));
    }
    this._personalDataItems = new Set(d.personal_data_items || []);
    this._personalDataTables = new Map();
    for (const entry of d.personal_data_tables || []) {
      this._personalDataTables.set(entry.table, entry);
    }
  }

  getPrincipalContext(principalId) {
    const context = { principal: principalId, entity: null, roles: null };
    if (!principalId) return context;
    const principalEntry = this.data.principals?.[principalId];
    if (!principalEntry?.entity) return context;
    context.entity = principalEntry.entity;
    const entityEntry = this.data.entities?.[context.entity];
    if (!entityEntry?.roles) return context;
    context.roles = entityEntry.roles;
    return context;
  }

  getOperationPurpose(operationEndpoint) {
    const opName = this._operationByEndpoint.get(operationEndpoint);
    if (!opName) return null;
    return this._purposeByOperation.get(opName) ?? null;
  }

  getPurposeData(purpose) {
    const set = this._maxDataByPurpose.get(purpose);
    return set ? [...set] : null;
  }

  checkPersonalData(query) {
    if (query == null) return null;
    let collectionName = query.mongooseCollection ? query.mongooseCollection.name : null;
    if (!collectionName) {
      const proto = Object.getPrototypeOf(query);
      collectionName = proto?.collection ? proto.collection.name : (query.collection?.name ?? null);
    }
    if (!collectionName) return null;
    return this._personalDataTables.get(collectionName) || null;
  }

  evaluateAccessControl(principalId, operationEndpoint) {
    const opName = this._operationByEndpoint.get(operationEndpoint);
    if (!opName) return false;
    const allOps = this._opsByRole.get('all');
    if (allOps && allOps.has(opName)) return true;

    const role = this.data.principals?.[principalId]?.role;
    if (!role) return false;
    const roleOps = this._opsByRole.get(role);
    return Boolean(roleOps && roleOps.has(opName));
  }

  evaluateDataTransferControl(principalId, operationEndpoint, dataFields, table, subjects) {
    const locationForTable = this.data.data_location?.[table];
    const personalData = new Set();
    if (locationForTable && Array.isArray(dataFields)) {
      for (const column of dataFields) {
        const item = locationForTable[column]?.data;
        if (item && this._personalDataItems.has(item)) {
          personalData.add(item);
        }
      }
    }

    // RuleKeeper rulekeeper.rego: allow if count(getPersonalData) == 0
    if (personalData.size === 0) return true;

    const opName = this._operationByEndpoint.get(operationEndpoint);
    if (!opName) return false;
    const purpose = this._purposeByOperation.get(opName);
    if (!purpose) return false;

    // 1. Data minimization
    const minimalData = this._maxDataByPurpose.get(purpose);
    if (!minimalData) return false;
    for (const item of personalData) {
      if (!minimalData.has(item)) return false;
    }

    // 2. Purpose limitation
    for (const item of personalData) {
      const allowedPurposes = this._purposesByData.get(item);
      if (!allowedPurposes || !allowedPurposes.has(purpose)) return false;
    }

    // 3. Lawfulness of processing
    const base = this._lawfulnessByPurpose.get(purpose);
    const requiresConsent = base === 'consent' || base === 'contract';
    if (!requiresConsent) return true;

    const ctx = this.getPrincipalContext(principalId);
    const roles = ctx.roles || [];
    if (roles.includes('Data Subject')) {
      const consentPurposes = this.data.consents?.[ctx.entity]?.purposes || [];
      return consentPurposes.includes(purpose);
    }

    if (roles.includes('Data Controller') || roles.includes('Data Processor')) {
      const list = subjects?.list || [];
      for (const subjectEntity of list) {
        const consentPurposes = this.data.consents?.[subjectEntity]?.purposes || [];
        if (!consentPurposes.includes(purpose)) return false;
      }
      return true;
    }

    return false;
  }
}

module.exports = { LocalPolicyManager };
