# DS593RK-K9 Evaluation & Benchmark Results

Measured on Node `v26.13.1` (`win32-x64`) using [correctness.js](../correctness.js), [benchmark.js](../benchmark.js), and [plot_results.py](../plot_results.py).

---

## 1. Latency Comparison: DOG + RuleKeeper vs. K9db Facsimile & Baselines

![Pure in-process enforcement latency and projected HTTP latency at 0.5 ms DB RTT](./latency_comparison.png)

### 1.1 Pure In-Process Enforcement Latency (Zero TCP/JWT Overhead)
| Workload | Baseline MERN | Manual RK | DOG + RK | K9db Native | K9db + RK | DOG / Base | DOG / K9db Native | DOG / K9db+RK |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `read_1hop_article` | 1.329 µs | 8.705 µs | 12.262 µs | 1.190 µs | 5.517 µs | 9.23x | 10.30x | 2.22x |
| `read_2hop_comment` | 0.575 µs | 5.714 µs | 11.200 µs | 0.889 µs | 2.043 µs | 19.48x | 12.60x | 5.48x |
| `read_3hop_reaction` | 0.287 µs | 1.963 µs | 9.168 µs | 0.715 µs | 2.979 µs | 31.94x | 12.82x | 3.08x |

### 1.2 End-to-End Keep-Alive HTTP Latency & DB Query Amplification
| Workload | Base MERN (0ms) | Manual RK (0ms) | DOG + RK (0ms) | K9db Native (0ms) | K9db + RK (0ms) | DOG DB Ops | K9db Ops | DOG/K9db (0ms) | Proj. DOG/K9db (@0.5ms) | Proj. DOG/K9db (@2.0ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `read_1hop_article` | 0.878 ms | 0.660 ms | 0.596 ms | 0.403 ms | 0.367 ms | 3 | 1 | 1.48x | 2.32x | 2.75x |
| `read_2hop_comment` | 0.600 ms | 0.499 ms | 0.567 ms | 0.442 ms | 0.413 ms | 4 | 1 | 1.28x | 2.73x | 3.51x |
| `read_3hop_reaction` | 0.492 ms | 0.401 ms | 0.469 ms | 0.374 ms | 0.504 ms | 5 | 1 | 1.25x | 3.40x | 4.41x |
| `list_20_comments` | 0.510 ms | 0.430 ms | 0.920 ms | 0.382 ms | 0.429 ms | 61 | 1 | 2.41x | 35.62x | 51.60x |
| `write_create_2hop` | 0.668 ms | 0.633 ms | 0.648 ms | 0.421 ms | 0.459 ms | 7 | 1 | 1.54x | 4.50x | 6.05x |
| `write_update_2hop` | 0.556 ms | 0.503 ms | 0.450 ms | 0.436 ms | 0.440 ms | 8 | 1 | 1.03x | 4.75x | 6.75x |
| `concurrent_8_read_2hop` | 5.785 ms | 3.885 ms | 3.318 ms | 2.945 ms | 4.293 ms | 4 | 1 | 1.13x | 1.54x | 2.29x |

---

## 2. Scaling with Ownership Depth & List Size

![Ownership depth and list size scaling for DOG+RuleKeeper vs. K9db Facsimile](./scaling_comparison.png)

### 2.1 Hop Depth Scaling (`OwnerResolver` vs. K9db O(1) Shard Lookup)
| Depth | DOG Mean (CPU) | DOG DB Lookups | K9db Mean (CPU) | K9db DB Lookups | Projected DOG/K9db @ 0.5ms RTT |
|---|---:|---:|---:|---:|---:|
| 1 hop | 0.009 ms | 1 | 0.002 ms | 1 | 1.01x |
| 2 hops | 0.007 ms | 2 | 0.001 ms | 1 | 2.01x |
| 3 hops | 0.009 ms | 3 | 0.001 ms | 1 | 3.01x |
| 4 hops | 0.010 ms | 4 | 0.000 ms | 1 | 4.02x |
| 5 hops | 0.009 ms | 5 | 0.000 ms | 1 | 5.02x |

### 2.2 List Size Scaling & Offline Build / Inference Latency
| Scenario | DOG + RuleKeeper | K9db Facsimile | Slowdown (CPU) | Projected @ 0.5ms RTT |
|---|---:|---:|---:|---:|
| List `1` comment | 0.009 ms (3 DB ops) | 0.001 ms (1 DB op) | 9.0x | 3.01x |
| List `10` comments | 0.078 ms (30 DB ops) | 0.003 ms (1 DB op) | 26.0x | 29.98x |
| List `25` comments | 0.207 ms (75 DB ops) | 0.007 ms (1 DB op) | 29.6x | 74.37x |
| List `50` comments | 0.380 ms (150 DB ops) | 0.015 ms (1 DB op) | 25.3x | 146.37x |
| List `100` comments | 0.764 ms (300 DB ops) | 0.013 ms (1 DB op) | 58.8x | 293.89x |

| Offline Schema Topology | Mean (ms) | p95 (ms) | Throughput (ops/s) |
|---|---:|---:|---:|
| Blog (3 models) `buildGraph` only | 0.004 | 0.008 | 208,044 |
| Blog (3 models) build + infer + translate | 0.035 | 0.045 | 27,949 |
| Extended (6 models) build + infer + translate | 0.028 | 0.048 | 34,850 |
| Linear chain `depth_2` / `depth_8` / `depth_16` | 0.006 / 0.154 / 0.264 | 0.009 / 0.187 / 0.458 | 158,604 / 6,480 / 3,774 |
| Diamond DAG `models_10` / `models_25` / `models_50` | 0.114 / 2.474 / 106.136 | 0.260 / 4.001 / 135.402 | 8,753 / 403 / 9 |

---

## 3. Correctness & GDPR SAR Performance

![Correctness agreement rate and GDPR SAR latency](./correctness_and_sar.png)

### 3.1 Correctness Across 42 Cases (`test_cases.json`)
| Category | Cases | DOG + RuleKeeper | Naive 1-Hop Manual RK | Naive RK False Allows | Naive RK False Denies |
|---|---:|---:|---:|---:|---:|
| `direct_ownership` | 6 | 100.0% (6/6) | 100.0% (6/6) | 0 | 0 |
| `transitive_2hop` | 8 | 100.0% (8/8) | 37.5% (3/8) | 0 | 5 |
| `transitive_3hop` | 4 | 100.0% (4/4) | 50.0% (2/4) | 0 | 2 |
| `shared_ownership` | 5 | 100.0% (5/5) | 60.0% (3/5) | 0 | 2 |
| `access_vs_ownership` | 3 | 100.0% (3/3) | 100.0% (3/3) | 0 | 0 |
| `dangling_references` | 5 | 100.0% (5/5) | 80.0% (4/5) | 1 | 0 |
| `controller_and_rbac` | 3 | 100.0% (3/3) | 100.0% (3/3) | 0 | 0 |
| `gdpr_policies` | 4 | 100.0% (4/4) | 100.0% (4/4) | 0 | 0 |
| `multi_record_list` | 2 | 100.0% (2/2) | 100.0% (2/2) | 0 | 0 |
| `ownership_transfer` | 2 | 100.0% (2/2) | 50.0% (1/2) | 1 | 0 |
| **Total** | **42** | **100.0% (42/42)** | **73.8% (31/42)** | **2** | **9** |

### 3.2 GDPR SAR Latency (200 Users, 4,200 Documents) & Developer Effort
| Operation / Metric | DOG + RuleKeeper | K9db Facsimile | Notes |
|---|---:|---:|---|
| GDPR `SAR GET` | 0.899 ms | 0.007 ms | K9db O(1) shard dump is **128.4x** faster |
| GDPR `SAR FORGET` | 0.964 ms | 0.048 ms | K9db shard-local delete is **20.1x** faster |
| Developer Effort (Blog) | 2 `annotateOwnership()` calls (~8 LOC) | SQL DDL + MySQL rewrite | Auto-generates 81 Rego + 70 SAR lines (vs. 61 manual entries) |
