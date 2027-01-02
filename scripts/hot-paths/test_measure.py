import unittest

from measure import parse, summary


class ReportChecks(unittest.TestCase):
    def test_nearest_rank(self):
        samples = summary(range(100, 0, -1))
        self.assertEqual((samples["p50"], samples["p99"]), (50, 99))

    def test_paired_page_size_survives_sequence_digit_change(self):
        rows = parse("""
            HP wire false 0 1398254 50000 2000000 3000000 5050000 8 6100000
            HP wire false 1 128 2060000 1000 3010000 5071000 8 6120000
            HP wire false 0 1398255 50000 2000000 3000000 5050000 8 6100000
            HP wire false 1 129 2060000 1000 3010000 5071000 8 6120000
        """)["samples"]
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows["wire.1365.false.1"]["first_ms"]["total"], 4.12)

    def test_calls(self):
        data = parse("HP calls board.list true 2000000 [[3000000,58],[4000000,59]] {}")
        self.assertEqual(data["samples"]["board.list.rtc"]["bytes"]["total"], 117)
        self.assertEqual(data["samples"]["board.list.rtc"]["wall_ms"]["p50"], 3)

    def test_split_board_and_page(self):
        rows = parse("""
            HP pressure rtc 1048576 true 4000000 32900
            HP pressure rtc 1048576 false 12000000 1398255
            HP pressure https 1048576 true 900000 32900
        """)["samples"]
        self.assertEqual(len(rows), 3)
        self.assertEqual(rows["pressure.rtc.1048576.true"]["wall_ms"]["p99"], 4)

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
