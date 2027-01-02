import unittest

from measure import parse


class ReportChecks(unittest.TestCase):
    def test_omits_text_and_unrelated_fields(self):
        data = parse(
            'unrelated\nCLIENT_WAITS_40 {"measurements":{},"freeform":"unrelated"}'
        )
        self.assertNotIn("unrelated", str(data))

    def test_diagnostics_cannot_split_a_report(self):
        import subprocess
        from unittest.mock import patch

        from measure import run

        def fixture(command, *, capture_output, **kwargs):
            self.assertTrue(capture_output)
            return subprocess.CompletedProcess(
                command,
                0,
                b'running 1 test\nCLIENT_WAITS_40 {"measurements":{}}\n',
                b"noisy diagnostic\n",
            )

        with (
            patch("subprocess.run", fixture),
            patch("os.getloadavg", return_value=(0, 0, 0)),
            patch("builtins.print"),
        ):
            self.assertEqual(run("test", "writers"), 0)

    def test_post_blockers_count_each_grant_once_without_ids(self):
        import json

        trace = {
            "requests": {"42": {"method": "thread.post"}},
            "reservations": [
                {"context": None},
                {
                    "context": {"request_id": 42, "phase": "action"},
                    "attempted_us": 0,
                    "granted_us": 6000,
                    "blockers": [
                        {
                            "family": "write",
                            "kind": "held",
                            "keys": [{"kind": "device", "id": 12345}],
                        },
                        {
                            "family": "write",
                            "kind": "held",
                            "keys": [{"kind": "device", "id": 56789}],
                        },
                    ],
                },
            ],
        }
        rows = parse("CLIENT_WAITS_40_TRACE " + json.dumps(trace))["info"][
            "post_grants"
        ]
        self.assertEqual(
            rows,
            [{"phase": "action", "wait_ms": 6, "conflicts": ["held/write/device"]}],
        )
