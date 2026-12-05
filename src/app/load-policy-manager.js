'use strict';

const { access } = require('node:fs/promises');
const { join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');

async function loadPolicyManager(readyPrincipal) {
  const policyDirectory = join(__dirname, '../../rulekeeper/RuleKeeper Middleware/pep');
  await Promise.all(['data.json', 'policies/access_control.wasm', 'policies/rulekeeper.wasm']
    .map(file => access(join(policyDirectory, file))));
  const policyManager = require(join(policyDirectory, 'PolicyManager'));
  policyManager.init();

  // The pinned PolicyManager loads asynchronously without returning readiness.
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      if (policyManager.getPrincipalContext(readyPrincipal)?.entity) break;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
    }
    if (Date.now() >= deadline) throw new Error('RuleKeeper policy data did not become ready');
    await wait(25);
  }
  return policyManager;
}

module.exports = { loadPolicyManager };
