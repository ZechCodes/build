"""python -m unittest test_bridge_api"""

import time
import unittest
from unittest.mock import Mock, patch

from bridge_api import BridgeApi, BridgeRefused, patiently


class Api(BridgeApi):
    """Answers from a list, without a bridge."""

    busy = 0

    def __init__(self, *answers):
        self.routes = {"tasks.list": {"verb": "POST", "path": "/v1/projects/{project_id}/task-queries"}}
        self.answers, self.paths, self.tokens = list(answers), [], 0
        self.issuer, self.headers = "https://app", {}
        self.session, self.checked_at = "one", time.monotonic()

    def bridge_token(self):
        self.tokens += 1
        if self.busy >= self.tokens:
            raise refused(429, "overloaded")
        return f"token {self.tokens}"

    def send(self, _verb, path, _body=None, **_headers):
        self.paths.append(path)
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer


def refused(status, code=None):
    return BridgeRefused("no", code, status)


TASKS = "/v1/projects/proj-1/task-queries"
OPENED = {"session_id": "two"}
NO_TASKS = {"result": {"tasks": []}}


class SignInTest(unittest.TestCase):
    """A bridge only signs a few sign-ins a minute, and the app needs some of them."""

    def test_opens_a_session_that_ran_out_again_with_the_token_it_has(self):
        for gone in (401, 404):
            api = Api(refused(gone), OPENED, NO_TASKS)
            api.checked_at -= 60
            self.assertEqual(api.call("tasks.list", project_id="proj-1"), {"tasks": []})
            self.assertEqual((api.tokens, api.session, api.paths), (0, "two", ["/v1/sessions/one", "/v1/sessions", TASKS]))

    def test_opens_it_again_when_it_runs_out_between_checks(self):
        api = Api(refused(401), OPENED, NO_TASKS)
        self.assertEqual(api.call("tasks.list", project_id="proj-1"), {"tasks": []})
        self.assertEqual((api.tokens, api.paths), (0, [TASKS, "/v1/sessions", TASKS]))

    def test_signs_in_again_when_the_token_ran_out_too(self):
        api = Api(refused(401), refused(401), OPENED, NO_TASKS)
        self.assertEqual(api.call("tasks.list", project_id="proj-1"), {"tasks": []})
        self.assertEqual((api.tokens, api.headers["Authorization"]), (1, "Bearer token 1"))

    def test_gives_up_when_that_does_not_help_or_something_else_is_wrong(self):
        for answers in ([refused(401), OPENED, refused(401)], [refused(401), refused(503)], [refused(503)]):
            api = Api(*answers)
            with self.assertRaises(BridgeRefused):
                api.call("tasks.list", project_id="proj-1")
            self.assertEqual((api.tokens, api.answers), (0, []))


class PatientTest(unittest.TestCase):
    """A bridge that has signed enough for now signs again within a minute."""

    def test_starts_over_until_the_bridge_signs_again(self):
        api = Api(OPENED)
        api.busy = 2
        with patch("bridge_api.time.sleep") as slept:
            api.sign_in()
        self.assertEqual((slept.call_count, api.headers["Authorization"], api.session), (2, "Bearer token 3", "two"))

    def test_any_other_refusal_stands_and_it_does_not_wait_forever(self):
        for code, seconds in (("forbidden", 60), ("overloaded", 0)):
            ask = Mock(side_effect=refused(429, code))
            with patch("bridge_api.PROOF_SECONDS", seconds), self.assertRaises(BridgeRefused):
                patiently(ask)
            self.assertEqual(ask.call_count, 1)


class ReadTest(unittest.TestCase):
    """A bridge turns a read away while something it depends on is changing."""

    def test_reads_again_once_the_change_is_over(self):
        api = Api(refused(503, "unavailable"), refused(503, "unavailable"), NO_TASKS)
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
