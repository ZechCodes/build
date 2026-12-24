"""Chromium starts only after the phone's addresses have stopped changing."""

import json
import unittest
from unittest.mock import MagicMock, patch

import link_settle


def link(*addresses, operstate="UP"):
    return {"ifname": "eth0", "operstate": operstate, "addr_info": list(addresses)}


IPV4 = {"family": "inet", "local": "10.72.0.2", "scope": "global"}
TENTATIVE = {"family": "inet6", "local": "fe80::1", "scope": "link", "tentative": True}
SETTLED = {"family": "inet6", "local": "fe80::1", "scope": "link"}


class LinkSettleTests(unittest.TestCase):
    def test_waits_for_the_link_local_address_to_exist_and_finish_duplicate_detection(self):
        for description, state, expected in [
            ("no IPv6 address yet", link(IPV4), False),
            ("still checking for a duplicate", link(IPV4, TENTATIVE), False),
            ("link not up", link(IPV4, SETTLED, operstate="DOWN"), False),
            ("settled", link(IPV4, SETTLED), True),
        ]:
            with self.subTest(description):
                self.assertEqual(link_settle.settled(state, ipv6=True), expected)

    def test_does_not_wait_for_an_ipv6_address_the_kernel_will_never_add(self):
        self.assertTrue(link_settle.settled(link(IPV4), ipv6=False))

    def test_polls_the_phone_link_until_it_settles(self):
        replies = [MagicMock(stdout=json.dumps([state])) for state in [link(IPV4, TENTATIVE), link(IPV4, SETTLED)]]
        with (
            patch.object(link_settle.subprocess, "run", side_effect=replies) as show,
            patch.object(link_settle, "ipv6_enabled", return_value=True),
        ):
            link_settle.wait_until_settled(["nsenter", "phone"])
        self.assertEqual(show.call_count, 2)
        self.assertEqual(show.call_args.args[0][:2], ["nsenter", "phone"])

    def test_reports_a_link_that_never_settles(self):
        with (
            patch.object(link_settle.subprocess, "run", return_value=MagicMock(stdout=json.dumps([link(TENTATIVE)]))),
            patch.object(link_settle, "ipv6_enabled", return_value=True),
            self.assertRaisesRegex(AssertionError, "did not settle"),
        ):
            link_settle.wait_until_settled([], seconds=0)


if __name__ == "__main__":
    unittest.main()
