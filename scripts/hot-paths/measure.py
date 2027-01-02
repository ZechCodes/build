"""Run built-in bridge timing tests sequentially, emitting numeric measurements only."""

import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

# Use --list to verify the test binary before accepting any results.
cases = {
    "reads": "mixed_mcp_reads_without_writers",
    "sql": "mixed_mcp_reads_with_four_heavy_sql_types",
    "grants": "time_client_waits_with_40_busy_agents",
    "writers": "time_client_waits_with_40_busy_agents",
    "activity": "busy_activity_publication_finishes_within_budget",
    "stalled": "stalled_stream_leaves_push_latency_p50_p95",
    "history": "long_task_open_meets_latency_budget",
    "retained": "task_snapshot_retained_history_meets_latency_budget",
    "recovery": "large_recovery_reads_finish_under_100ms_while_the_app_lock_is_held",
}


def post_grants(trace):
    """Keep one row per post reservation. Multiple blockers may overlap."""
    result = []
    for row in trace["reservations"]:
        context = row["context"]
        if not context:
            continue
        request = trace["requests"].get(str(context["request_id"]))
        if (
            not request
            or request["method"] != "thread.post"
            or row["granted_us"] is None
        ):
            continue
        conflicts = {
            "/".join([block["kind"], block["family"], key["kind"]])
            for block in row["blockers"]
            for key in block["keys"]
        }
        result.append(
            {
                "phase": context["phase"],
                "wait_ms": (row["granted_us"] - row["attempted_us"]) / 1000,
                "conflicts": sorted(conflicts),
            }
        )
    return result


def parse(text):
    info = {}
    for line in text.splitlines():
        for marker in (
            "CLIENT_WAITS_40 ",
            "TASK820_ACTIVITY ",
            "sync_large_read components=",
        ):
            if marker in line:
                record = json.loads(line.split(marker, 1)[1])
                if marker.startswith("CLIENT"):
                    # Exclude request traces, string diagnostics, and thresholds.
                    record["violation_count"] = len(record.get("budget_violations", []))
                    record = {
                        k: v
                        for k, v in record.items()
                        if isinstance(v, (float, int))
                        or k
                        in {
                            "measurements",
                            "diff_refresh_settlement_holds",
                            "load_average_before",
                            "load_average_after",
                        }
                    }
                info[marker.split()[0]] = record
        if "CLIENT_WAITS_40_TRACE " in line:
            trace = json.loads(line.split("CLIENT_WAITS_40_TRACE ", 1)[1])
            info["post_grants"] = post_grants(trace)
        if "TASK771_MCP_READS " in line:
            report = json.loads(line.split("TASK771_MCP_READS ", 1)[1])
            info["mixed"] = report["measurements"]
            info["failures"] = len(report["failures"])
            info["overlap"] = report["reads_before_writers_finished"]
        for marker in (
            "task_open entries=",
            "sync_large_read method=",
            "sync_large_read id=",
            "push->event ",
        ):
            if marker in line:
                info.setdefault("counters", []).append(
                    re.findall(r"\d+(?:\.\d+)?(?:µs|ms|s)?", line.split(marker, 1)[1])
                )
    return {"info": info}


def run(binary, case):
    env = {
        k: v for k, v in os.environ.items() if k in ("PATH", "TMPDIR", "LANG", "LC_ALL")
    }
    # Optional host-specific admission threshold for serial runs on a shared host.
    limit = float(os.environ.get("HOT_PATH_MAX_LOAD", "7"))
    while limit > 0 and os.getloadavg()[0] >= limit:
        time.sleep(5)
    with tempfile.TemporaryDirectory() as root:
        env.update(
            HOME=root,
            XDG_CONFIG_HOME=root,
            XDG_DATA_HOME=root,
            XDG_STATE_HOME=root,
            XDG_CACHE_HOME=root,
        )
        if case == "grants":
            env["BUILD_TEST_SCOPE_TRACE"] = "1"
        name = cases[case]
        start_load = os.getloadavg()
        start = time.monotonic()
        result = subprocess.run(
            [binary, "--ignored", "--test-threads=1", "--nocapture", name],
            check=False,
            env=env,
            # Avoid interleaving diagnostics with large JSON writes.
            capture_output=True,
            timeout=900,
        )
        elapsed = time.monotonic() - start
        streams = result.stdout + b"\n" + result.stderr
        data = streams.decode(errors="replace")
        status = result.returncode
        if "running 1 test\n" not in data:
            raise RuntimeError("expected exactly one matching test")
        parsed = parse(data)
        if case == "grants" and not parsed["info"].get("post_grants"):
            raise RuntimeError("missing thread.post grants")
        print(
            json.dumps(
                dict(
                    case=case,
                    load_before=start_load,
                    load_after=os.getloadavg(),
                    seconds=elapsed,
                    status=status,
                    **parsed,
                )
            ),
            flush=True,
        )
        return status


if __name__ == "__main__":
    exe = str(Path(sys.argv[1]).resolve())
    statuses = [run(exe, case) for case in (sys.argv[2:] or cases)]
    sys.exit(int(any(statuses)))
