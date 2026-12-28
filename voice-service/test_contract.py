# SPDX-License-Identifier: Apache-2.0
"""Offline checks for the published shapes and scripted conversations."""

import unittest
from itertools import permutations
from pathlib import Path

from validate import ContractError, load, read_json, verify_manifest

ROOT = Path(__file__).resolve().parent


class VoiceContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.contract = load(ROOT)

    def test_manifest(self):
        verify_manifest(ROOT)

    def test_scripted_sessions(self):
        vectors = self.contract.vectors
        self.assertEqual(len(vectors), len({vector["name"] for vector in vectors}))
        self.assertGreaterEqual(sum("reject" not in vector for vector in vectors), 8)
        for vector in vectors:
            with self.subTest(vector=vector["name"]):
                if "reject" not in vector:
                    state = self.contract.trace(vector["steps"], vector["setup"])
                    if "observe" in vector:
                        expected = vector["observe"]
                        self.assertEqual(
                            state.overflow_turns, expected["overflow_turns"]
                        )
                        self.assertEqual(
                            state.forwarded,
                            list(map(tuple, expected["forwarded_audio"])),
                        )
                    continue
                with self.assertRaises(ContractError) as result:
                    self.contract.trace(vector["steps"], vector["setup"])
                self.assertEqual(result.exception.kind, vector["reject"]["kind"])
                self.assertEqual(result.exception.step, vector["reject"]["step"])

    def test_duplicate_overflow_is_inert(self):
        vector = next(
            v
            for v in self.contract.vectors
            if v["name"] == "round_overflow_after_final"
        )
        steps = vector["steps"]
        report = next(
            i for i, step in enumerate(steps) if step["event"]["type"] == "error"
        )
        repeated = [*steps[:report], steps[report], *steps[report:]]
        state = self.contract.trace(repeated, vector["setup"])
        self.assertEqual(state.overflow_turns, [1])
        self.assertEqual(state.forwarded, [(2, 0)])

    def test_transport_bodies(self):
        for vector in read_json(ROOT / "transport.json")["readiness"]:
            with self.subTest(vector=vector["name"]):
                if "reject" in vector:
                    with self.assertRaises(ContractError) as result:
                        self.contract.readiness(vector["status"], vector["body"])
                    self.assertEqual(result.exception.kind, vector["reject"])
                else:
                    self.contract.readiness(vector["status"], vector["body"])

    def test_generated_cut_races(self):
        vector = next(v for v in self.contract.vectors if v["name"] == "cut_race")
        steps = vector["steps"]
        first_race = next(i for i, s in enumerate(steps) if s.get("race"))
        stable, race = steps[:first_race], steps[first_race:-1]
        done = steps[-1]
        accepted = 0
        for order in permutations(race):
            names = [step["race"] for step in order]
            with self.subTest(order=names):
                second, third, fourth, cut = (
                    names.index(key) for key in ("second", "third", "fourth", "cut")
                )
                # Racing deltas were sent before the service saw the cut. The socket
                # preserves their order and the done it sends after handling the cut.
                if second < third < fourth:
                    result = self.contract.trace(
                        [*stable, *order, done], vector["setup"]
                    )
                    starts = [
                        0,
                        *(
                            step["event"]["start"]
                            for step in order[:cut]
                            if step["race"] in {"second", "third", "fourth"}
                        ),
                    ]
                    self.assertEqual(result.forwarded, [(1, start) for start in starts])
                    accepted += 1
                else:
                    with self.assertRaises(ContractError) as result:
                        self.contract.trace([*stable, *order, done], vector["setup"])
                    self.assertEqual(result.exception.kind, "ordering")
        self.assertEqual(accepted, 4)


if __name__ == "__main__":
    unittest.main()
