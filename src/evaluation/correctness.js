/**
 * correctness.js
 * Evaluation harness for correctness measurement:
 * compares DOG-derived policy decisions against manually-written RuleKeeper policies.
 *
 * Metrics:
 *   - Agreement rate: fraction of test cases where both give the same decision
 *   - False allows:   DOG says ALLOW, manual says DENY
 *   - False denies:   DOG says DENY,  manual says ALLOW
 *
 * Run with: node src/evaluation/correctness.js
 */

const fs = require('fs');
const path = require('path');

/** @typedef {{ principal: string, collection: string, operation: string, expected?: boolean }} TestCase */

/**
 * Load test cases from a JSON file.
 * Format: array of { principal, collection, operation, ... }
 * @param {string} filePath
 * @returns {TestCase[]}
 */
function loadTestCases(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

/**
 * Run correctness evaluation (supports both synchronous and async evaluators).
 * @param {TestCase[]} testCases
 * @param {Function}   manualEval - (principal, collection, op, tc) => boolean | Promise<boolean>
 * @param {Function}   dogEval    - (principal, collection, op, tc) => boolean | Promise<boolean>
 * @returns {Promise<{ total: number, agree: number, agreementRate: number, falseAllows: number, falseDenies: number, byCategory: Object, mismatches: Array }>}
 */
async function evaluate(testCases, manualEval, dogEval) {
  let agree = 0;
  let falseAllows = 0;
  let falseDenies = 0;
  let groundTruthMatches = 0;
  const byCategory = {};
  const mismatches = [];

  for (const tc of testCases) {
    const manual = Boolean(await manualEval(tc.principal, tc.collection, tc.operation, tc));
    const dog = Boolean(await dogEval(tc.principal, tc.collection, tc.operation, tc));

    const cat = tc.category || 'uncategorized';
    if (!byCategory[cat]) {
      byCategory[cat] = { total: 0, agree: 0, falseAllows: 0, falseDenies: 0 };
    }
    byCategory[cat].total++;

    if (typeof tc.expected === 'boolean' && dog === tc.expected) {
      groundTruthMatches++;
    }

    if (manual === dog) {
      agree++;
      byCategory[cat].agree++;
    } else {
      if (dog && !manual) {
        falseAllows++;
        byCategory[cat].falseAllows++;
      } else {
        falseDenies++;
        byCategory[cat].falseDenies++;
      }
      mismatches.push({
        id: tc.id || null,
        category: cat,
        description: tc.description || null,
        manual,
        dog,
        expected: tc.expected ?? null
      });
    }
  }

  const total = testCases.length;
  return {
    total,
    agree,
    agreementRate: total === 0 ? 1 : agree / total,
    groundTruthAccuracy: total === 0 ? 1 : groundTruthMatches / total,
    falseAllows,
    falseDenies,
    byCategory,
    mismatches
  };
}

/**
 * Print a summary table to stdout and save correctness_results.json.
 */
function printResults(results) {
  console.log('\n=== Correctness Evaluation Results ===');
  console.log(`Total test cases      : ${results.total}`);
  console.log(`Agreement rate        : ${(results.agreementRate * 100).toFixed(1)}% (${results.agree}/${results.total})`);
  if (typeof results.groundTruthAccuracy === 'number') {
    console.log(`Ground-truth accuracy : ${(results.groundTruthAccuracy * 100).toFixed(1)}%`);
  }
  console.log(`False allows          : ${results.falseAllows}`);
  console.log(`False denies          : ${results.falseDenies}`);

  if (results.byCategory && Object.keys(results.byCategory).length > 0) {
    console.log('\nBy Category:');
    for (const [cat, stats] of Object.entries(results.byCategory)) {
      const rate = ((stats.agree / stats.total) * 100).toFixed(1);
      console.log(`  - ${cat.padEnd(22)} ${String(stats.agree).padStart(2)}/${String(stats.total).padEnd(2)} (${rate}%)  FA:${stats.falseAllows} FD:${stats.falseDenies}`);
    }
  }

  if (results.naiveManualComparison) {
    const n = results.naiveManualComparison;
    console.log('\n=== Naive 1-Hop Manual RuleKeeper vs. Ground Truth ===');
    console.log(`Agreement rate        : ${(n.agreementRate * 100).toFixed(1)}% (${n.agree}/${n.total})`);
    console.log(`False allows          : ${n.falseAllows}  False denies: ${n.falseDenies}`);
    console.log(`(Naive 1-hop RuleKeeper fails on multi-hop transitive and shared/access paths without manual rewrites.)`);
  }

  const resultsPath = path.join(__dirname, 'correctness_results.json');
  fs.writeFileSync(resultsPath, JSON.stringify(results, null, 2));
  console.log(`\nResults written to ${resultsPath}`);
}

/**
 * Run the full correctness comparison against test_cases.json.
 */
async function runCorrectnessSuite() {
  const {
    buildEvaluationDOG,
    createConfiguredPolicyManager,
    seedEvaluationStore
  } = require('./fixtures');
  const {
    createManualRuleKeeperMiddleware,
    createGroundTruthManualEvaluator,
    createDOGEvaluator
  } = require('./manual-baseline');

  const testCasesPath = path.join(__dirname, 'test_cases.json');
  const testCases = loadTestCases(testCasesPath);
  const { descriptorsByModel } = buildEvaluationDOG();
  const policyManager = createConfiguredPolicyManager();
  const store = seedEvaluationStore();

  const manualGroundTruth = createGroundTruthManualEvaluator({ policyManager, store });
  const dogEvaluator = createDOGEvaluator({ policyManager, store, descriptorsByModel });

  // Also evaluate naive 1-hop RuleKeeper (`personal_data_tables`) to quantify its transitive gap
  const naiveMiddleware = createManualRuleKeeperMiddleware({ policyManager, store });
  const tableMap = {
    Article: 'articles',
    Comment: 'comments',
    Reaction: 'reactions',
    SharedDraft: 'shareddrafts',
    Annotation: 'annotations'
  };
  const naiveEval = async (principal, collection, operation, tc) => {
    naiveMiddleware.clearCache();
    const docs = Array.isArray(tc.documents)
      ? tc.documents
      : tc.document
        ? [tc.document]
        : tc.recordId
          ? [await store.findById(collection, tc.recordId)]
          : [];
    if (docs.length === 0 || docs.some(d => !d)) return false;
    const filter = tc.recordId ? { _id: tc.recordId } : { _id: { $in: docs.map(d => d._id) } };
    // Ensure ad-hoc document is visible in naive query if not already stored
    for (const d of docs) {
      if (!(await store.findById(collection, d._id))) {
        store.insertSync(collection, d);
      }
    }
    const res = await naiveMiddleware.evaluateQuery({
      principal,
      operation,
      collection,
      table: tableMap[collection],
      records: docs,
      filter
    });
    return res.allowed;
  };

  const results = await evaluate(testCases, manualGroundTruth, dogEvaluator);
  const naiveComparison = await evaluate(testCases, manualGroundTruth, naiveEval);
  results.naiveManualComparison = {
    total: naiveComparison.total,
    agree: naiveComparison.agree,
    agreementRate: naiveComparison.agreementRate,
    falseAllows: naiveComparison.falseAllows,
    falseDenies: naiveComparison.falseDenies,
    byCategory: naiveComparison.byCategory
  };

  return results;
}

if (require.main === module) {
  runCorrectnessSuite()
    .then(results => {
      printResults(results);
      if (results.agreementRate < 1) process.exitCode = 1;
    })
    .catch(err => {
      console.error(err);
      process.exitCode = 1;
    });
}

module.exports = { loadTestCases, evaluate, printResults, runCorrectnessSuite };
