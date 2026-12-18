const fs = require('fs');
const path = require('path');
const { DOGBuilder } = require('../dog/DOGBuilder');
const { PolicyTranslator } = require('../dog/PolicyTranslator');
const { createRuleKeeperReadMiddleware } = require('./RuleKeeperReadMiddleware');
const { createRuleKeeperWriteService } = require('./RuleKeeperWriteService');

const DERIVED_REGO_PATH = path.join(
  __dirname,
  '../../rulekeeper/RuleKeeper Manager/policies/dog_derived.rego'
);
const DERIVED_SAR_PATH = path.join(
  __dirname,
  '../../rulekeeper/RuleKeeper Manager/policies/dog_sar_policies.json'
);

async function initWithDOG(mongoose, rulekeeper, manifestPath) {
  console.log('[DOG Bridge] Building Data Ownership Graph...');
  const startBuild = Date.now();

  const dogBuilder = new DOGBuilder(mongoose);
  const dog = dogBuilder.build();

  const buildTime = Date.now() - startBuild;
  console.log(`[DOG Bridge] DOG built in ${buildTime}ms. Collections: ${dog.getCollections().join(', ')}`);

  console.log('[DOG Bridge] Translating DOG to Rego policies...');
  const startTranslate = Date.now();

  const translator = new PolicyTranslator(dog);
  const regoRules = translator.generateAccessControlRego();
  const sarPolicies = translator.generateSARPolicies();

  const translateTime = Date.now() - startTranslate;
  console.log(`[DOG Bridge] Policy translation done in ${translateTime}ms.`);

  fs.writeFileSync(DERIVED_REGO_PATH, regoRules, 'utf8');
  fs.writeFileSync(DERIVED_SAR_PATH, JSON.stringify(sarPolicies, null, 2), 'utf8');
  console.log(`[DOG Bridge] Wrote derived Rego to ${DERIVED_REGO_PATH}`);

  const timings = { buildTime, translateTime };
  const timingsPath = path.join(__dirname, '../../src/evaluation/dog_timings.json');
  fs.writeFileSync(timingsPath, JSON.stringify(timings, null, 2));

  rulekeeper.init(mongoose);

  return { dog, timings };
}

module.exports = { initWithDOG, createRuleKeeperReadMiddleware, createRuleKeeperWriteService };
