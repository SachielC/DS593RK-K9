"""
plot_results.py
Generate simple, clean matplotlib figures from benchmark_results.json and
correctness_results.json.

Usage:
    python src/evaluation/plot_results.py
"""

import json
from pathlib import Path
import matplotlib.pyplot as plt
import numpy as np


EVAL_DIR = Path(__file__).resolve().parent
FIG_DIR = EVAL_DIR / "figures"
FIG_DIR.mkdir(parents=True, exist_ok=True)

with (EVAL_DIR / "benchmark_results.json").open("r", encoding="utf-8") as f:
    bench = json.load(f)

with (EVAL_DIR / "correctness_results.json").open("r", encoding="utf-8") as f:
    corr = json.load(f)

plt.rcParams.update({
    "font.size": 10,
    "axes.titlesize": 11,
    "axes.titleweight": "bold",
    "axes.spines.top": False,
    "axes.spines.right": False,
    "axes.grid": True,
    "grid.alpha": 0.25,
    "grid.linestyle": "--",
})

COLORS = {
    "baseline": "#64748b",
    "manual": "#f59e0b",
    "dog": "#2563eb",
    "k9": "#10b981",
}


def plot_latency_comparison():
    fig, ax = plt.subplots(figsize=(6.2, 3.8), dpi=200)

    http_ops = [
        ("read_1hop_article", "1-Hop\nRead"),
        ("read_2hop_comment", "2-Hop\nRead"),
        ("read_3hop_reaction", "3-Hop\nRead"),
        ("write_create_2hop", "Create\n2-Hop"),
        ("write_update_2hop", "Update\n2-Hop"),
    ]
    x = np.arange(len(http_ops))
    w = 0.2
    by_mode = bench["http"]["byMode"]

    h_base = [by_mode["baseline_mern"][k]["projectedMsAt0_5msRtt"] for k, _ in http_ops]
    h_man = [by_mode["manual_rulekeeper"][k]["projectedMsAt0_5msRtt"] for k, _ in http_ops]
    h_dork = [by_mode["dog_rulekeeper"][k]["projectedMsAt0_5msRtt"] for k, _ in http_ops]
    h_k9 = [by_mode["k9db_native"][k]["projectedMsAt0_5msRtt"] for k, _ in http_ops]

    ax.bar(x - 1.5 * w, h_base, w, label="Baseline MERN", color=COLORS["baseline"])
    ax.bar(x - 0.5 * w, h_man, w, label="Manual RuleKeeper", color=COLORS["manual"])
    b_dork = ax.bar(x + 0.5 * w, h_dork, w, label="DORK", color=COLORS["dog"])
    ax.bar(x + 1.5 * w, h_k9, w, label="K9DB Native", color=COLORS["k9"])

    for bar in b_dork:
        ax.text(
            bar.get_x() + bar.get_width() / 2,
            bar.get_height() + 0.08,
            f"{bar.get_height():.2f}",
            ha="center",
            va="bottom",
            fontsize=8,
            fontweight="bold",
            color=COLORS["dog"],
        )

    ax.set_title("HTTP Request Latency (0.5 ms DB RTT)")
    ax.set_ylabel("Projected Latency (ms)")
    ax.set_xticks(x)
    ax.set_xticklabels([lbl for _, lbl in http_ops])
    ax.set_ylim(0, max(h_dork) * 1.24)
    ax.legend(frameon=False, fontsize=8.5, loc="upper left", ncol=2)

    fig.tight_layout()
    fig.savefig(FIG_DIR / "latency_comparison.png", bbox_inches="tight")
    plt.close(fig)


def plot_scaling_comparison():
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11, 4.0), dpi=180)
    rtt = 0.5

    # Panel A: Hop depth scaling (1..5 hops)
    hops = [1, 2, 3, 4, 5]
    hop_data = bench["scaling"]["hopScaling"]
    dog_hop = [hop_data[f"hops_{h}"]["dogResolveMeanMs"] + hop_data[f"hops_{h}"]["dogDbLookups"] * rtt for h in hops]
    k9_hop = [hop_data[f"hops_{h}"]["k9dbReadMeanMs"] + hop_data[f"hops_{h}"]["k9dbDbLookups"] * rtt for h in hops]

    ax1.plot(hops, dog_hop, marker="o", linewidth=2.2, color=COLORS["dog"], label="DOG + RK (O(H) DB lookups)")
    ax1.plot(hops, k9_hop, marker="s", linewidth=2.2, color=COLORS["k9"], label="K9db Facsimile (O(1) shard)")
    ax1.set_title("Ownership Depth Scaling (0.5 ms DB RTT)")
    ax1.set_xlabel("Ownership Chain Depth (Hops)")
    ax1.set_ylabel("Latency (ms)")
    ax1.set_xticks(hops)
    ax1.set_ylim(0, max(dog_hop) * 1.18)
    ax1.legend(frameon=False, fontsize=8.5, loc="upper left")

    # Panel B: List size scaling (1..100 records)
    counts = [1, 10, 25, 50, 100]
    list_data = bench["scaling"]["listScaling"]
    dog_list = [list_data[f"records_{n}"]["dogListMeanMs"] + list_data[f"records_{n}"]["dogDbLookups"] * rtt for n in counts]
    k9_list = [list_data[f"records_{n}"]["k9dbScanMeanMs"] + list_data[f"records_{n}"]["k9dbDbLookups"] * rtt for n in counts]

    ax2.plot(counts, dog_list, marker="o", linewidth=2.2, color=COLORS["dog"], label="DOG + RK (3N DB lookups)")
    ax2.plot(counts, k9_list, marker="s", linewidth=2.2, color=COLORS["k9"], label="K9db Facsimile (1 shard scan)")
    ax2.set_title("List Query Scaling (0.5 ms DB RTT)")
    ax2.set_xlabel("Records Returned (N)")
    ax2.set_ylabel("Latency (ms)")
    ax2.set_xticks(counts)
    ax2.set_ylim(0, max(dog_list) * 1.15)
    ax2.legend(frameon=False, fontsize=8.5, loc="upper left")

    fig.tight_layout()
    fig.savefig(FIG_DIR / "scaling_comparison.png", bbox_inches="tight")
    plt.close(fig)


def plot_correctness_and_sar():
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11, 4.0), dpi=180)

    # Panel A: Correctness summary
    cats = [
        ("Overall (42)", corr["agreementRate"] * 100, corr["naiveManualComparison"]["agreementRate"] * 100),
        ("2-Hop (8)", 100.0, corr["naiveManualComparison"]["byCategory"]["transitive_2hop"]["agree"] / 8 * 100),
        ("3-Hop (4)", 100.0, corr["naiveManualComparison"]["byCategory"]["transitive_3hop"]["agree"] / 4 * 100),
        ("Shared (5)", 100.0, corr["naiveManualComparison"]["byCategory"]["shared_ownership"]["agree"] / 5 * 100),
    ]
    x = np.arange(len(cats))
    w = 0.34
    dog_pct = [c[1] for c in cats]
    man_pct = [c[2] for c in cats]

    b1 = ax1.bar(x - w / 2, dog_pct, w, label="DOG + RuleKeeper", color=COLORS["dog"])
    b2 = ax1.bar(x + w / 2, man_pct, w, label="Naive 1-Hop Manual RK", color=COLORS["manual"])
    for bar in list(b1) + list(b2):
        ax1.text(
            bar.get_x() + bar.get_width() / 2,
            bar.get_height() + 1.5,
            f"{bar.get_height():.0f}%",
            ha="center",
            va="bottom",
            fontsize=8,
        )

    ax1.set_title("Policy Correctness Agreement Rate")
    ax1.set_ylabel("Agreement with Ground Truth (%)")
    ax1.set_xticks(x)
    ax1.set_xticklabels([c[0] for c in cats])
    ax1.set_ylim(0, 130)
    ax1.legend(frameon=False, fontsize=8.5, loc="upper right", ncol=2)

    # Panel B: GDPR SAR Latency (200 users, 4,200 docs)
    sar = bench["scaling"]["gdprSar"]
    sar_labels = ["SAR GET\n(Export)", "SAR FORGET\n(Cascade Delete)"]
    x2 = np.arange(len(sar_labels))
    dog_sar = [sar["gdprGet"]["dogScanMeanMs"], sar["gdprForget"]["dogCascadeMeanMs"]]
    k9_sar = [sar["gdprGet"]["k9dbShardMeanMs"], sar["gdprForget"]["k9dbShardForgetMeanMs"]]

    s1 = ax2.bar(x2 - w / 2, dog_sar, w, label="DOG + RuleKeeper Scan", color=COLORS["dog"])
    s2 = ax2.bar(x2 + w / 2, k9_sar, w, label="K9db Facsimile Shard", color=COLORS["k9"])
    for bar in list(s1) + list(s2):
        ax2.text(
            bar.get_x() + bar.get_width() / 2,
            bar.get_height() + 0.02,
            f"{bar.get_height():.3f} ms",
            ha="center",
            va="bottom",
            fontsize=8,
        )

    ax2.set_title("GDPR SAR Latency (200 Users, 4,200 Docs)")
    ax2.set_ylabel("Mean Latency (ms)")
    ax2.set_xticks(x2)
    ax2.set_xticklabels(sar_labels)
    ax2.set_ylim(0, max(dog_sar) * 1.22)
    ax2.legend(frameon=False, fontsize=8.5, loc="upper left")

    fig.tight_layout()
    fig.savefig(FIG_DIR / "correctness_and_sar.png", bbox_inches="tight")
    plt.close(fig)


if __name__ == "__main__":
    plot_latency_comparison()
    plot_scaling_comparison()
    plot_correctness_and_sar()
    print(f"Generated figures in {FIG_DIR}")
