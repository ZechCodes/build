"""Read an existing diagnostic log from stdin. Output only aggregate allowlisted metrics."""

import collections
import itertools
import json
import math
import re
import sys

start, stop = sys.argv[1:]
methods = {
    "agent.activity",
    "agent.deliver",
    "agent.poll_status",
    "app.off_lock_job.apply.diff_refresh",
    "bridge.resume",
    "mcp.control.workspace",
    "mcp.control.review",
    "mcp.control.conversation",
    "mcp.control.task",
    "tasks.custody.scan",
    "tasks.custody.settle",
    "tasks.delivery.immediate",
    "webhooks.list",
    "reviews.delivery.write",
    "snapshot.maintenance.install",
    "entity.seen",
    "board.list",
    "tasks.list",
    "thread.post",
    "sync.snapshot",
    "thread.page",
    "tasks.get",
}
groups = collections.defaultdict(lambda: collections.defaultdict(list))
counters = collections.defaultdict(list)
for line in sys.stdin:
    stamp = re.search(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d", line[:64])
    if not stamp or not start <= stamp[0] < stop:
        continue
    fields = dict(re.findall(r"\b([a-z_]+)=([0-9]+(?:\.[0-9]+)?)", line))
    if "bridge_memory " in line:
        key = "memory"
        allowed = "rss_bytes anon_rss_bytes swap_bytes published_history_items attention_entries"
    elif "diff_refresh_apply_totals " in line:
        labels = dict(re.findall(r"\b([a-z_]+)=([a-z_-]+)", line))
        shape = tuple(
            labels.get(k, "")
            for k in ("job_kind", "apply_guard", "apply_outcome", "run_stat_fill")
        )
        if (
            not set(shape)
            <= {
                "",
                "run_stat",
                "workspace_summary",
                "external_scan",
                "install",
                "publish",
                "superseded",
                "deferred",
                "published",
                "retry",
                "sync_fallback",
                "unchanged",
                "material",
                "age_only",
                "no_scan_result",
                "inserted",
                "replaced",
                "first_fill",
                "refill",
            }
            or not {"apply_count_total", "apply_hold_ms_total"} <= fields.keys()
        ):
            continue
        counters[shape].append(
            (int(fields["apply_count_total"]), float(fields["apply_hold_ms_total"]))
        )
        continue
    else:
        m = re.search(
            r"\b(app_lock_hold=|scope_wait=|slow frame )([a-z_.]+)(?:/([\d.]+)| total=)",
            line,
        )
        if not m:
            continue
        key = m[1].rstrip("= ") + "/" + (m[2] if m[2] in methods else "other")
        if m[3]:
            fields["total"] = m[3]
        allowed = "total held handler handler_cpu_ms cpu_ms lock_wait queued permit_wait scope_wait pool_wait summary_metadata_publication_ms summary_metadata_publication_cpu_ms runq_ms"
        if "run_stat_fill=refill" in line:
            allowed += " run_stat_insert_snapshot_prepare_ms run_stat_insert_snapshot_commit_ms run_stat_insert_read_metadata_ms run_stat_insert_watchers_ms run_stat_insert_notice_watchers_ms run_stat_insert_registry_reconcile_ms"
    for k in allowed.split():
        if k in fields:
            groups[key][k].append(float(fields[k]))


def stats(values):
    v = sorted(values)
    return [
        len(v),
        round(sum(v), 3),
        v[(len(v) - 1) // 2],
        v[math.ceil(0.99 * len(v)) - 1],
        v[-1],
    ]


print(
    json.dumps(
        {k: {phase: stats(v) for phase, v in g.items()} for k, g in groups.items()}
    )
)
# Only positive counter deltas between consecutive reports, excluding restarts.
for shape, rows in counters.items():
    steps = [
        (c - a, d - b)
        for (a, b), (c, d) in itertools.pairwise(rows)
        if c > a and d >= b
    ]
    print(
        *shape, len(rows), sum(n for n, _ in steps), round(sum(t for _, t in steps), 3)
    )
