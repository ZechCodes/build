#!/usr/bin/env python3
"""Run the Linux/glibc memory_probe example in fresh, niced child processes."""

import argparse
import json
import os
from pathlib import Path
import random
import statistics
import subprocess
import time


MODES = ("baseline", "arenas8", "no-thp", "both")
RSS_STOP_KIB = 6 * 1024 * 1024


def environment():
    # Keep inherited allocator tuning out of the four-way comparison. The
    # executable applies its mode before creating any workload threads.
    return {
        key: value
        for key, value in os.environ.items()
        if not key.startswith("MALLOC_")
        and key not in {"GLIBC_TUNABLES", "LD_PRELOAD", "LD_AUDIT"}
    }


def resident_kib(child):
    try:
        status = Path(f"/proc/{child.pid}/status").read_text()
    except FileNotFoundError:
        return 0
    for row in status.splitlines():
        if row.startswith("VmRSS:"):
            return int(row.split()[1])
    return 0


def run(binary, mode, rounds, scale, followup, output):
    with output.open("x") as log:
        with subprocess.Popen(
            ["nice", "-n", "10", binary, mode, str(rounds), str(scale), str(followup)],
            stdout=log,
            stderr=subprocess.STDOUT,
            env=environment(),
        ) as child:
            deadline = time.monotonic() + 600
            while child.poll() is None:
                if resident_kib(child) >= RSS_STOP_KIB or time.monotonic() >= deadline:
                    child.kill()
                    raise RuntimeError(f"probe exceeded its RSS or wall limit: {output}")
                time.sleep(0.2)
            if child.returncode:
                raise RuntimeError(f"probe exit {child.returncode}: {output}")
    return [json.loads(line) for line in output.read_text().splitlines()]


def summarize(samples):
    by_phase = {row["phase"]: row for row in samples}
    rounds = [row for row in samples if row["phase"] == "round"]
    start, end = by_phase["parked"], rounds[-1]
    before, plateau, trimmed = (by_phase[phase] for phase in ("before_idle", "plateau", "trimmed"))
    if plateau["threads"] != 240:
        raise ValueError(f"expected 240 threads: {plateau}")
    if plateau["mode"] in {"arenas8", "both"} and plateau["malloc"]["arenas"] > 8:
        raise ValueError(f"arena limit did not apply: {plateau}")
    if plateau["mode"] in {"no-thp", "both"} and plateau["anon_huge_kib"]:
        raise ValueError(f"unexpected anonymous huge pages: {plateau}")
    seconds = end["seconds"] - start["seconds"]
    faults = end["minor_faults"] - start["minor_faults"]
    window = min(5, len(rounds) // 2)
    final = statistics.median(row["rss_kib"] for row in rounds[-window:])
    previous = statistics.median(row["rss_kib"] for row in rounds[-2 * window:-window])
    trimmed_from = by_phase.get("after_post", plateau)
    row = {
        "live_mib": plateau["live_bytes"] / (1024 * 1024),
        "rss_mib": plateau["rss_kib"] / 1024,
        "thp_mib": plateau["anon_huge_kib"] / 1024,
        "unnamed_rw_mib": plateau["unnamed_rw_kib"] / 1024,
        "unnamed_thp_mib": plateau["unnamed_rw_huge_kib"] / 1024,
        "before_idle_live_mib": before["live_bytes"] / (1024 * 1024),
        "before_idle_rss_mib": before["rss_kib"] / 1024,
        "before_idle_thp_mib": before["anon_huge_kib"] / 1024,
        "before_idle_unnamed_rw_mib": before["unnamed_rw_kib"] / 1024,
        "before_idle_unnamed_thp_mib": before["unnamed_rw_huge_kib"] / 1024,
        "faults_per_sec": faults / seconds,
        "faults_per_work": faults / (239 * len(rounds)),
        "work_seconds": seconds,
        "tail_rss_change_mib": (final - previous) / 1024,
        "trim_saving_mib": (trimmed_from["rss_kib"] - trimmed["rss_kib"]) / 1024,
        "dropped_rss_mib": by_phase["fixture_dropped"]["rss_kib"] / 1024,
        "peak_rss_mib": max(max(sample["rss_kib"], sample["peak_rss_kib"])
                            for sample in samples if "rss_kib" in sample) / 1024,
        "arenas": plateau["malloc"]["arenas"],
    }
    if "collapse_sweep" in by_phase:
        row.update(summarize_collapse(by_phase, rounds))
    return row


def summarize_collapse(by_phase, rounds):
    sweep = by_phase["collapse_sweep"]
    before = by_phase["before_collapse"]
    after = by_phase["after_collapse"]
    post_start = by_phase["post_start"]
    post_end = by_phase["post_round"]
    settled = by_phase["after_post"]
    count = post_end["round"] - post_start["round"]
    if sweep["attempted"] == 0 or sweep["eligible"] != sweep["attempted"] + sweep["skipped_ceiling"]:
        raise ValueError(f"invalid collapse coverage: {sweep}")
    if sweep["attempted"] != sweep["accepted"] + sweep["refused"]:
        raise ValueError(f"invalid collapse outcome counts: {sweep}")
    if sweep["mode"] == "no-thp" and (sweep["accepted"] or after["anon_huge_kib"]):
        raise ValueError(f"process-local THP control did not prevent collapse: {sweep}, {after}")
    seconds = post_end["seconds"] - post_start["seconds"]
    faults = post_end["minor_faults"] - post_start["minor_faults"]
    pre_start = rounds[-count - 1] if len(rounds) > count else by_phase["parked"]
    pre_end = rounds[-1]
    pre_seconds = pre_end["seconds"] - pre_start["seconds"]
    return {
        "collapse_live_delta_bytes": after["live_bytes"] - before["live_bytes"],
        "collapse_rss_delta_mib": (after["rss_kib"] - before["rss_kib"]) / 1024,
        "collapse_unnamed_delta_mib": (after["unnamed_rw_kib"] - before["unnamed_rw_kib"]) / 1024,
        "collapse_huge_delta_mib": (after["anon_huge_kib"] - before["anon_huge_kib"]) / 1024,
        "collapse_unnamed_huge_delta_mib": (after["unnamed_rw_huge_kib"] - before["unnamed_rw_huge_kib"]) / 1024,
        "post_collapse_unnamed_huge_pct": 100 * after["unnamed_rw_huge_kib"] / after["unnamed_rw_kib"],
        "post_work_rss_mib": settled["rss_kib"] / 1024,
        "post_work_huge_mib": settled["anon_huge_kib"] / 1024,
        "post_work_live_mib": settled["live_bytes"] / (1024 * 1024),
        "pre_tail_seconds": pre_seconds,
        "pre_tail_faults_per_sec": (pre_end["minor_faults"] - pre_start["minor_faults"]) / pre_seconds,
        "post_seconds": seconds,
        "post_seconds_per_round": seconds / count,
        "post_faults_per_sec": faults / seconds,
        "post_faults_per_work": faults / (239 * count),
        **{key: sweep[key] for key in (
            "eligible", "attempted", "accepted", "refused", "skipped_ceiling",
            "skipped_nonresident", "collapse_seconds",
        )},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--rounds", default=20, type=int)
    parser.add_argument("--repeats", default=5, type=int)
    parser.add_argument("--scale", default=1, type=int)
    parser.add_argument("--collapse", action="store_true",
                        help="test forced collapse, then run eight more work rounds")
    args = parser.parse_args()
    if not 2 <= args.rounds <= 100 or not 1 <= args.scale <= 4 or args.repeats < 1:
        parser.error("use 2–100 rounds, scale 1–4, and at least one repeat")
    args.output.mkdir(parents=True, exist_ok=False)
    rng = random.Random(1749)
    modes = MODES[:-1] if args.collapse else MODES
    followup = 8 if args.collapse else 0
    collected = {mode: [] for mode in modes}
    with (args.output / "runs.jsonl").open("x") as manifest:
        for repeat in range(1, args.repeats + 1):
            order = list(modes)
            rng.shuffle(order)
            for mode in order:
                output = args.output / f"{repeat:02d}-{mode}.jsonl"
                samples = run(str(args.binary.resolve()), mode, args.rounds, args.scale, followup, output)
                row = summarize(samples)
                collected[mode].append(row)
                print(json.dumps({"repeat": repeat, "mode": mode, **row}), file=manifest, flush=True)
                if args.collapse:
                    print(f"{output.name}: RSS {row['rss_mib']:.1f} MiB, "
                          f"collapse delta {row['collapse_rss_delta_mib']:+.1f} MiB", flush=True)
                else:
                    print(f"{output.name}: RSS {row['rss_mib']:.1f} MiB", flush=True)
    keys = list(collected[MODES[0]][0])
    print("\nAll values are medians [minimum, maximum].")
    print("| Mode | " + " | ".join(keys) + " |")
    print("|---" * (len(keys) + 1) + "|")
    for mode, rows in collected.items():
        columns = []
        for key in keys:
            values = [row[key] for row in rows]
            columns.append(f"{statistics.median(values):.1f} [{min(values):.1f}, {max(values):.1f}]")
        print(f"| {mode} | " + " | ".join(columns) + " |")


if __name__ == "__main__":
    main()
