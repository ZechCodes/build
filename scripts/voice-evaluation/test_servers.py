"""python -m unittest test_servers"""

import os
from pathlib import Path
import signal
import subprocess
import sys
import time
import unittest

HERE = Path(__file__).parent
START_AND_WAIT = """
from contextlib import ExitStack
from pathlib import Path
from servers import launch
print(launch(ExitStack(), ["sleep", "60"], env=None, cwd=".", log=Path("/dev/null")).pid, flush=True)
input()
"""


class LaunchTest(unittest.TestCase):
    def test_a_server_ends_even_when_the_suite_is_killed(self):
        suite = subprocess.Popen([sys.executable, "-c", START_AND_WAIT], cwd=HERE, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.addCleanup(suite.stdin.close)
        self.addCleanup(suite.stdout.close)
        server = int(suite.stdout.readline())
        self.until(lambda: name(server) == "sleep")
        suite.send_signal(signal.SIGKILL)
        suite.wait()
        self.addCleanup(end, server)
        self.until(lambda: name(server) is None)

    def until(self, condition):
        deadline = time.monotonic() + 5
        while not condition():
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.02)


def name(process):
    """What runs under this number, or None once it has ended."""
    try:
        status = Path(f"/proc/{process}/status").read_text()
    except (FileNotFoundError, ProcessLookupError):
        return None
    return None if "State:\tZ" in status else status.split()[1]


def end(process):
    if name(process) == "sleep":
        os.kill(process, signal.SIGKILL)


if __name__ == "__main__":
    unittest.main()
