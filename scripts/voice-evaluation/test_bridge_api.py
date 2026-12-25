"""python -m unittest test_bridge_api"""

import time
import unittest
from unittest.mock import patch

from bridge_api import BridgeApi, BridgeRefused


class Api(BridgeApi):
    """Answers from a list, without a bridge."""

    def __init__(self, *answers):
        self.routes = {"tasks.list": {"verb": "POST", "path": "/v1/projects/{project_id}/task-queries"}}
        self.answers, self.paths, self.sign_ins = list(answers), [], 0
        self.session, self.checked_at = "one", time.monotonic()

    def sign_in(self):
        self.sign_ins += 1

    def send(self, _verb, path, _body=None, **_headers):
        self.paths.append(path)
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer


def refused(status, code=None):
    return BridgeRefused("no", code, status)


class SignInTest(unittest.TestCase):
    def test_signs_in_again_when_the_token_runs_out_between_checks(self):
        api = Api(refused(401), {"result": {"tasks": []}})
        self.assertEqual(api.call("tasks.list", project_id="proj-1"), {"tasks": []})
        self.assertEqual((api.sign_ins, api.paths), (1, ["/v1/projects/proj-1/task-queries"] * 2))

    def test_gives_up_when_that_does_not_help_or_something_else_is_wrong(self):
        for answers, sign_ins in (([refused(401), refused(401)], 1), ([refused(503)], 0)):
            api = Api(*answers)
            with self.assertRaises(BridgeRefused):
                api.call("tasks.list", project_id="proj-1")
            self.assertEqual(api.sign_ins, sign_ins)


class ReadTest(unittest.TestCase):
    """A bridge turns a read away while something it depends on is changing."""

    def test_reads_again_once_the_change_is_over(self):
        api = Api(refused(503, "unavailable"), refused(503, "unavailable"), {"result": {"tasks": []}})
        self.assertEqual(api.read("tasks.list", project_id="proj-1"), {"tasks": []})

    def test_any_other_refusal_stands(self):
        api = Api(refused(403, "forbidden"))
        with self.assertRaises(BridgeRefused):
            api.read("tasks.list", project_id="proj-1")

    def test_does_not_wait_forever(self):
        api = Api(*[refused(503, "unavailable")] * 9)
        with patch("bridge_api.READ_SECONDS", 0), self.assertRaises(BridgeRefused):
            api.read("tasks.list", project_id="proj-1")
        self.assertEqual(len(api.paths), 1)


if __name__ == "__main__":
    unittest.main()
