"""Wait for the phone's network to stop changing before Chromium starts.

The kernel adds an IPv6 link-local address when a link comes up, then takes one
to two seconds to check it for duplicates. When that ends, Chromium sees an
address change and fails every request in flight with ERR_NETWORK_CHANGED,
including the modules of a page it is still loading.
"""

import json
from pathlib import Path
import subprocess
import time


def ipv6_enabled():
    disabled = Path("/proc/sys/net/ipv6/conf/default/disable_ipv6")
    return disabled.exists() and disabled.read_text().strip() == "0"


def settled(link, ipv6):
    link_local = [row for row in link["addr_info"] if row["family"] == "inet6" and row["scope"] == "link"]
    return (link["operstate"] == "UP" and bool(link_local) == ipv6
            and not any(row.get("tentative") for row in link["addr_info"]))


def wait_until_settled(namespace, seconds=10):
    ipv6 = ipv6_enabled()
    deadline = time.monotonic() + seconds
    while True:
        shown = subprocess.run([*namespace, "ip", "-j", "addr", "show", "dev", "eth0"],
                               text=True, capture_output=True, check=True).stdout
        if settled(json.loads(shown)[0], ipv6):
            return
        assert time.monotonic() < deadline, f"the phone's network did not settle within {seconds}s: {shown}"
        time.sleep(0.05)
