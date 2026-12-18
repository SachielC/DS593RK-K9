# Project Proposal: K9DB Data Ownership Graph + RuleKeeper

## Overall Pipeline

The project consists of **5 parts**, divided into two stages: offline ownership inference and runtime policy enforcement.

```text
[Offline Stage]

1. Schema & Ownership Annotations
              ↓
2. Data Ownership Graph (DOG) Builder
              ↓
   Ownership Descriptors / Paths
              ↓
[Runtime Stage]

3. DOG Owner Resolver
              ↓
4. RuleKeeper Integration & Enforcement
              ↓
        Allow / Deny

5. Evaluation (Correctness, Performance, Developer Effort)
```

## Part 1 — Schema & Ownership Annotations

**Goal:** Define the input format for ownership inference.

**Tasks:**
- Extract collection schemas and reference relationships from MongoDB/Mongoose.
- Define ownership annotations inspired by K9DB (`OWNED_BY`, etc.).
- Identify data subject collections.
- Represent direct ownership relationships between collections.

**Output:** Schema metadata and annotated ownership relationships.

## Part 2 — Data Ownership Graph (DOG) Builder

**Goal:** Automatically infer ownership relationships from schema annotations.

**Tasks:**
- Construct a schema-level ownership graph.
- Generate direct ownership descriptors.
- Infer multi-hop transitive ownership paths.
- Detect cycles and handle multiple ownership paths where supported.
- Generate ownership metadata for runtime resolution.

**Output:** DOG and ownership descriptors for each collection.

## Part 3 — DOG Owner Resolver

**Goal:** Resolve actual data owners from MongoDB records using inferred ownership paths.

**Tasks:**
- Translate ownership descriptors into MongoDB queries.
- Resolve direct ownership through reference fields.
- Resolve transitive ownership through multi-hop queries.
- Return owner IDs for matching documents.
- Handle missing references and duplicate owners.

**Output:** Resolved data subject IDs.

## Part 4 — RuleKeeper Integration & Enforcement

**Goal:** Integrate DOG ownership information into RuleKeeper's existing policy enforcement pipeline.

**Tasks:**
- Extend RuleKeeper to recognize DOG-derived ownership metadata.
- Connect the DOG Resolver to Mongoose middleware.
- Convert resolved owner IDs into RuleKeeper's `subjects` format.
- Reuse existing Rego/WASM policy evaluation.
- Support ownership enforcement for CRUD operations.

**Output:** An integrated system that makes Allow/Deny decisions using automatically inferred ownership relationships.

The existing Conduit blog API can run with DOG enforcement through `npm run start:blog`. See the [blog integration guide](src/app/blog/README.md) for configuration, legacy comment migration, and acceptance tests.

## Part 5 — Evaluation

**Goal:** Evaluate the correctness, overhead, and practical benefits of DOG-enhanced RuleKeeper.

**Tasks:**
- **Correctness:** Test direct and transitive ownership inference and authorization decisions.
- **Performance:** Measure inference time, owner-resolution latency, and end-to-end request overhead.
- **Developer Effort:** Compare manual ownership declarations with DOG-based annotations.
- **Baseline Comparison:** Compare original RuleKeeper with DOG-enhanced RuleKeeper using equivalent ownership policies where possible.

**Output:** Evaluation results and an end-to-end demonstration.

## Implementation Scope

**Core MVP:**
- Schema annotations
- Direct ownership inference
- Multi-hop transitive ownership inference
- MongoDB owner resolution
- RuleKeeper policy enforcement
- Correctness and performance evaluation

**Optional Extensions:**
- Multiple ownership paths and shared ownership
- Variable/reverse ownership
- Ownership indexing and caching
- Incremental ownership updates

## Reproducing Results

### Prerequisites

1. **Node.js 18+** and **npm** (for all evaluations and tests).
2. **Git submodules** (needed for WASM integration tests, the interactive blog demo, and original RuleKeeper model line counts in developer-effort metrics):
   ```sh
   git submodule update --init --recursive
   ```
3. **Node dependencies** from the repository root:
   ```sh
   npm install
   ```
4. **Optional — Python 3** with `matplotlib` and `numpy` (only needed to regenerate PNG figures from JSON results).
5. **Optional — MongoDB (`mongod`) and OPA v1 (`opa`)** with `tar` on `PATH` (only needed for live MongoDB/WASM integration tests in `test/` and the interactive Conduit blog demo).

### 1. Correctness Evaluation (Offline)

Evaluates the 42 scenarios in `src/evaluation/test_cases.json` against both the ground-truth manual policy and the naive 1-hop RuleKeeper baseline using `LocalPolicyManager` and the in-memory `AsyncDocumentStore` (no MongoDB or OPA binary required):

```sh
npm run eval:correctness
```

- Prints overall agreement rate, ground-truth accuracy, false allows, false denies, per-category breakdown, and the naive 1-hop comparison.
- Writes results to `src/evaluation/correctness_results.json`.

### 2. Performance, Scaling & Developer Effort Benchmarks (Offline)

Runs offline DOG build/inference/translation latency benchmarks, 5-system Express HTTP benchmarks (`baseline_mern`, `manual_rulekeeper`, `dog_rulekeeper`, `k9db_native`, `k9db_plus_rulekeeper`), in-process enforcement micro-benchmarks, hop-depth / list-size / GDPR SAR scaling benchmarks, and repository developer-effort counts:

```sh
npm run eval:benchmark
```

- Prints summary tables to stdout.
- Writes full results to `src/evaluation/benchmark_results.json`.

### 3. Regenerating Evaluation Figures

Reads `src/evaluation/benchmark_results.json` and `src/evaluation/correctness_results.json` and generates `latency_comparison.png`, `scaling_comparison.png`, and `correctness_and_sar.png` in `src/evaluation/figures/`:

```sh
python src/evaluation/plot_results.py
```

### 4. Test Suite (Unit + Live MongoDB / RuleKeeper WASM Integration)

Run the offline unit tests (`evaluation.test.js`, `owner-resolution.test.js`, `resolver-adapters.test.js`, `rulekeeper-read.test.js`):

```sh
npm test
```

Without extra environment variables, the live MongoDB and OPA/WASM tests are skipped. To run the full integration suite (`test/resolver-mongodb.test.js` and `test/rulekeeper-read-wasm.test.js`):

- Set `OPA_BIN` to an OPA v1 executable.
- Set `MONGODB_TEST_URI` to a MongoDB URI where tests may create and drop disposable databases.
- Set `MONGODB_WRITE_TEST_URI` to a disposable MongoDB replica-set URI (required for multi-document transaction tests and Conduit blog API tests).

```sh
OPA_BIN=/path/to/opa \
MONGODB_TEST_URI="mongodb://127.0.0.1:27017" \
MONGODB_WRITE_TEST_URI="mongodb://127.0.0.1:27017/?replicaSet=rs0" \
npm test
```

### 5. End-to-End Conduit Blog Demo

With `zsh`, `mongod`, and OPA v1 available (via `PATH` or `BLOG_DEMO_NODE`, `BLOG_DEMO_MONGOD`, `BLOG_DEMO_OPA`):

Terminal 1 (starts a disposable replica set, compiles RuleKeeper Rego to WASM, seeds demo fixtures, and starts the API on port `3100`):
```sh
/bin/zsh scripts/blog-api-demo.zsh
```

Terminal 2 (runs the 5 HTTP acceptance scenarios: authorized access, unauthorized access, missing ownership reference + backfill, ownership transfer authorization, and batch rollback):
```sh
/bin/zsh scripts/check-blog-api.zsh
```